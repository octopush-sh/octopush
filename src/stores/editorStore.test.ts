import { describe, it, expect, vi, beforeEach } from "vitest";

const readFileChecked = vi.fn();
const writeFile = vi.fn();
const fileMeta = vi.fn();
const pushToast = vi.fn();

vi.mock("../lib/ipc", () => ({
  ipc: {
    readFileChecked: (...a: unknown[]) => readFileChecked(...a),
    writeFile: (...a: unknown[]) => writeFile(...a),
    fileMeta: (...a: unknown[]) => fileMeta(...a),
  },
}));
vi.mock("../components/Toasts", () => ({ pushToast: (...a: unknown[]) => pushToast(...a) }));
vi.mock("../lib/editorLang", () => ({ langForExtension: () => "javascript" }));

import { useEditorStore } from "./editorStore";

function reset() {
  useEditorStore.setState({
    filesByWs: {}, activeByWs: {}, saveConflict: null, pendingRevealByWs: {}, navByWs: {},
  });
  vi.clearAllMocks();
  // Default: disk matches the tracked state (no external change).
  fileMeta.mockResolvedValue({ mtimeMs: 100, size: 2 });
}

describe("editorStore.openFile", () => {
  beforeEach(reset);

  it("opens a text file with content, mtime and size", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "hi", size: 2, mtime: 111 });
    await useEditorStore.getState().openFile("ws", "/a.ts");
    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f).toMatchObject({ path: "/a.ts", content: "hi", savedContent: "hi", kind: "text", mtime: 111, size: 2 });
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(false);
  });

  it("opens a binary file with no content and is never dirty", async () => {
    readFileChecked.mockResolvedValue({ kind: "binary", size: 1000, mtime: 5 });
    await useEditorStore.getState().openFile("ws", "/x.war");
    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f).toMatchObject({ kind: "binary", binaryReason: "binary", content: "", size: 1000 });
    expect(useEditorStore.getState().isDirty("ws", "/x.war")).toBe(false);
  });

  it("maps unsupportedEncoding to a binary file with that reason", async () => {
    readFileChecked.mockResolvedValue({ kind: "unsupportedEncoding", size: 4, mtime: 5 });
    await useEditorStore.getState().openFile("ws", "/x.bin");
    expect(useEditorStore.getState().getFiles("ws")[0]).toMatchObject({
      kind: "binary", binaryReason: "unsupportedEncoding",
    });
  });

  it("prompts before opening a large text file; declining opens nothing", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "big", size: 5_000_000, mtime: 1 });
    const confirm = vi.fn().mockResolvedValue(false);
    await useEditorStore.getState().openFile("ws", "/big.ts", confirm);
    expect(confirm).toHaveBeenCalledWith(5_000_000, "/big.ts");
    expect(useEditorStore.getState().getFiles("ws")).toHaveLength(0);
  });

  it("re-reads a tooLarge file (cap raised) when the user confirms", async () => {
    readFileChecked
      .mockResolvedValueOnce({ kind: "tooLarge", size: 99_000_000 })
      .mockResolvedValueOnce({ kind: "text", content: "huge", size: 99_000_000, mtime: 2 });
    const confirm = vi.fn().mockResolvedValue(true);
    await useEditorStore.getState().openFile("ws", "/huge.log", confirm);
    expect(readFileChecked).toHaveBeenNthCalledWith(2, "/huge.log", Number.MAX_SAFE_INTEGER);
    expect(useEditorStore.getState().getFiles("ws")[0]).toMatchObject({ kind: "text", content: "huge" });
    expect(confirm).toHaveBeenCalledTimes(1);
  });
});

describe("editorStore.saveActive", () => {
  beforeEach(reset);

  async function openText() {
    readFileChecked.mockResolvedValue({ kind: "text", content: "v1", size: 2, mtime: 100 });
    await useEditorStore.getState().openFile("ws", "/a.ts");
  }

  it("updates savedContent + mtime on success", async () => {
    await openText();
    useEditorStore.getState().setContent("ws", "/a.ts", "v2");
    writeFile.mockResolvedValue({ mtime: 200 });
    await useEditorStore.getState().saveActive("ws");
    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f.savedContent).toBe("v2");
    expect(f.mtime).toBe(200);
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(false);
  });

  it("toasts on write failure and leaves the file dirty", async () => {
    await openText();
    useEditorStore.getState().setContent("ws", "/a.ts", "v2");
    writeFile.mockRejectedValue(new Error("permission denied"));
    await useEditorStore.getState().saveActive("ws");
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ level: "error" }));
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(true);
  });

  it("marks only the written content as saved — typing during the write stays dirty", async () => {
    await openText();
    useEditorStore.getState().setContent("ws", "/a.ts", "v2");

    let resolveWrite!: (v: { mtime: number }) => void;
    writeFile.mockReturnValue(new Promise((r) => { resolveWrite = r; }));

    const save = useEditorStore.getState().saveActive("ws", { force: true });
    expect(writeFile).toHaveBeenCalledWith("/a.ts", "v2"); // write in flight

    // The user keeps typing while the write awaits.
    useEditorStore.getState().setContent("ws", "/a.ts", "v2 + typed during write");

    resolveWrite({ mtime: 300 });
    await save;

    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f.savedContent).toBe("v2");                    // what actually hit disk
    expect(f.content).toBe("v2 + typed during write");    // buffer untouched
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(true);
  });
});

describe("editorStore.saveActive — external-change guard", () => {
  beforeEach(reset);

  async function openText() {
    readFileChecked.mockResolvedValue({ kind: "text", content: "v1", size: 2, mtime: 100 });
    await useEditorStore.getState().openFile("ws", "/a.ts");
    useEditorStore.getState().setContent("ws", "/a.ts", "v2");
  }

  it("blocks the save, records a conflict and flags diskStale when the disk is newer", async () => {
    await openText();
    fileMeta.mockResolvedValue({ mtimeMs: 999, size: 2 });
    await useEditorStore.getState().saveActive("ws");
    expect(writeFile).not.toHaveBeenCalled();
    expect(useEditorStore.getState().saveConflict).toMatchObject({ path: "/a.ts", kind: "changed" });
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(true);
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale).toBe(true);
  });

  it("blocks the save when the disk mtime differs in either direction (e.g. checkout to an older commit)", async () => {
    await openText(); // tracked mtime 100
    fileMeta.mockResolvedValue({ mtimeMs: 50, size: 2 }); // older than tracked
    await useEditorStore.getState().saveActive("ws");
    expect(writeFile).not.toHaveBeenCalled();
    expect(useEditorStore.getState().saveConflict).toMatchObject({ path: "/a.ts", kind: "changed" });
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale).toBe(true);
  });

  it("records a deleted conflict, flags diskStale and skips the write when the file is gone", async () => {
    await openText();
    fileMeta.mockResolvedValue(null);
    await useEditorStore.getState().saveActive("ws");
    expect(writeFile).not.toHaveBeenCalled();
    expect(useEditorStore.getState().saveConflict).toMatchObject({ path: "/a.ts", kind: "deleted" });
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale).toBe(true);
  });

  it("dismissing the conflict (Keep editing / Escape) keeps the buffer intact with diskStale as the signal", async () => {
    await openText(); // buffer content "v2", unsaved
    fileMeta.mockResolvedValue({ mtimeMs: 999, size: 2 });
    await useEditorStore.getState().saveActive("ws");
    expect(useEditorStore.getState().saveConflict).not.toBeNull();

    // Escape in the dialog maps to onCancel, which only clears the conflict.
    useEditorStore.getState().clearSaveConflict();

    expect(useEditorStore.getState().saveConflict).toBeNull();
    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f.content).toBe("v2");          // edits intact
    expect(f.diskStale).toBe(true);        // persistent status-bar chip
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(true);
    expect(writeFile).not.toHaveBeenCalled();
  });

  it("force save skips the disk check and writes", async () => {
    await openText();
    fileMeta.mockResolvedValue({ mtimeMs: 999, size: 2 }); // would conflict
    writeFile.mockResolvedValue({ mtime: 1000 });
    await useEditorStore.getState().saveActive("ws", { force: true });
    expect(fileMeta).not.toHaveBeenCalled();
    expect(writeFile).toHaveBeenCalledWith("/a.ts", "v2");
    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f.savedContent).toBe("v2");
    expect(f.mtime).toBe(1000);
    expect(useEditorStore.getState().saveConflict).toBeNull();
  });

  it("clearSaveConflict resets the conflict", async () => {
    await openText();
    fileMeta.mockResolvedValue(null);
    await useEditorStore.getState().saveActive("ws");
    expect(useEditorStore.getState().saveConflict).not.toBeNull();
    useEditorStore.getState().clearSaveConflict();
    expect(useEditorStore.getState().saveConflict).toBeNull();
  });

  it("a successful save clears the disk-stale flag", async () => {
    await openText();
    // Flag the buffer stale (dirty + disk changed on focus) ...
    fileMeta.mockResolvedValue({ mtimeMs: 500, size: 2 });
    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale).toBe(true);
    // ... then force-save over it.
    writeFile.mockResolvedValue({ mtime: 600 });
    await useEditorStore.getState().saveActive("ws", { force: true });
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale).toBe(false);
  });
});

describe("editorStore.reloadFromDisk", () => {
  beforeEach(reset);

  it("replaces the buffer, clears dirty and bumps the version", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "v1", size: 2, mtime: 100 });
    await useEditorStore.getState().openFile("ws", "/a.ts");
    useEditorStore.getState().setContent("ws", "/a.ts", "local edits");

    readFileChecked.mockResolvedValue({ kind: "text", content: "disk", size: 4, mtime: 500 });
    const ok = await useEditorStore.getState().reloadFromDisk("ws", "/a.ts");
    expect(ok).toBe(true);
    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f).toMatchObject({
      content: "disk", savedContent: "disk", mtime: 500, size: 4, diskStale: false,
    });
    expect(f.version).toBe(1);
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(false);
  });

  it("toasts and leaves the buffer intact when the re-read fails", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "v1", size: 2, mtime: 100 });
    await useEditorStore.getState().openFile("ws", "/a.ts");

    readFileChecked.mockRejectedValue(new Error("gone"));
    const ok = await useEditorStore.getState().reloadFromDisk("ws", "/a.ts");
    expect(ok).toBe(false);
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ level: "error" }));
    expect(useEditorStore.getState().getFiles("ws")[0].content).toBe("v1");
  });
});

describe("editorStore.openFile — open at line (pending reveal)", () => {
  beforeEach(reset);

  it("records a pending reveal when opening a new file with a line", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "hi", size: 2, mtime: 1 });
    await useEditorStore.getState().openFile("ws", "/a.ts", undefined, 42);
    expect(useEditorStore.getState().getPendingReveal("ws")).toMatchObject({
      path: "/a.ts", line: 42,
    });
  });

  it("records a pending reveal when re-opening an already-open file with a line", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "hi", size: 2, mtime: 1 });
    await useEditorStore.getState().openFile("ws", "/a.ts");
    expect(useEditorStore.getState().getPendingReveal("ws")).toBeNull();

    await useEditorStore.getState().openFile("ws", "/a.ts", undefined, 7);
    expect(useEditorStore.getState().getPendingReveal("ws")).toMatchObject({
      path: "/a.ts", line: 7,
    });
    expect(readFileChecked).toHaveBeenCalledTimes(1); // no re-read
  });

  it("carries a column into the reveal when one is given", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "hi", size: 2, mtime: 1 });
    await useEditorStore.getState().openFile("ws", "/a.ts", undefined, 42, 7);
    expect(useEditorStore.getState().getPendingReveal("ws")).toEqual({
      path: "/a.ts", line: 42, col: 7,
    });
    await useEditorStore.getState().openFile("ws", "/a.ts", undefined, 3, 2);
    expect(useEditorStore.getState().getPendingReveal("ws")).toEqual({
      path: "/a.ts", line: 3, col: 2,
    });
  });

  it("a plain open clears any stale pending reveal for the workspace", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "hi", size: 2, mtime: 1 });
    await useEditorStore.getState().openFile("ws", "/a.ts", undefined, 42);
    await useEditorStore.getState().openFile("ws", "/b.ts");
    expect(useEditorStore.getState().getPendingReveal("ws")).toBeNull();
  });

  it("a declined large-file open leaves no pending reveal", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "big", size: 5_000_000, mtime: 1 });
    const confirm = vi.fn().mockResolvedValue(false);
    await useEditorStore.getState().openFile("ws", "/big.ts", confirm, 9);
    expect(useEditorStore.getState().getPendingReveal("ws")).toBeNull();
  });

  it("clearPendingReveal consumes the reveal", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "hi", size: 2, mtime: 1 });
    await useEditorStore.getState().openFile("ws", "/a.ts", undefined, 3);
    useEditorStore.getState().clearPendingReveal("ws");
    expect(useEditorStore.getState().getPendingReveal("ws")).toBeNull();
  });
});

describe("editorStore.revealLine", () => {
  beforeEach(reset);

  async function openA() {
    readFileChecked.mockResolvedValue({ kind: "text", content: "hi", size: 2, mtime: 1 });
    await useEditorStore.getState().openFile("ws", "/a.md");
  }

  it("records a reveal for an already-open file", async () => {
    await openA();
    useEditorStore.getState().revealLine("ws", "/a.md", 12);
    expect(useEditorStore.getState().getPendingReveal("ws")).toEqual({
      path: "/a.md", line: 12,
    });
  });

  it("is a no-op for a path that isn't open", async () => {
    await openA();
    useEditorStore.getState().revealLine("ws", "/never-opened.md", 12);
    expect(useEditorStore.getState().getPendingReveal("ws")).toBeNull();
  });

  // EditorPane's reveal effect keys on the reveal's identity, so repeating the
  // same jump has to hand it a fresh object or the second jump never fires.
  it("hands a fresh object to the same line twice", async () => {
    await openA();
    useEditorStore.getState().revealLine("ws", "/a.md", 12);
    const first = useEditorStore.getState().getPendingReveal("ws");
    useEditorStore.getState().revealLine("ws", "/a.md", 12);
    const second = useEditorStore.getState().getPendingReveal("ws");
    expect(second).toEqual(first);
    expect(second).not.toBe(first);
  });

  it("floors the line at 1 and rounds a fractional line", async () => {
    await openA();
    useEditorStore.getState().revealLine("ws", "/a.md", 0);
    expect(useEditorStore.getState().getPendingReveal("ws")?.line).toBe(1);
    useEditorStore.getState().revealLine("ws", "/a.md", 4.6);
    expect(useEditorStore.getState().getPendingReveal("ws")?.line).toBe(5);
  });

  it("keeps other workspaces' reveals untouched", async () => {
    await openA();
    readFileChecked.mockResolvedValue({ kind: "text", content: "hi", size: 2, mtime: 1 });
    await useEditorStore.getState().openFile("ws2", "/b.md");
    useEditorStore.getState().revealLine("ws", "/a.md", 3);
    expect(useEditorStore.getState().getPendingReveal("ws2")).toBeNull();
  });
});

describe("editorStore.reorderFiles", () => {
  beforeEach(reset);

  async function openThree() {
    readFileChecked.mockImplementation((path: unknown) =>
      Promise.resolve({ kind: "text", content: String(path), size: 2, mtime: 1 }),
    );
    await useEditorStore.getState().openFile("ws", "/a.ts");
    await useEditorStore.getState().openFile("ws", "/b.ts");
    await useEditorStore.getState().openFile("ws", "/c.ts");
  }

  const order = () => useEditorStore.getState().getFiles("ws").map((f) => f.path);

  it("moves a tab forward (drag right)", async () => {
    await openThree();
    useEditorStore.getState().reorderFiles("ws", 0, 2);
    expect(order()).toEqual(["/b.ts", "/c.ts", "/a.ts"]);
  });

  it("moves a tab backward (drag left)", async () => {
    await openThree();
    useEditorStore.getState().reorderFiles("ws", 2, 0);
    expect(order()).toEqual(["/c.ts", "/a.ts", "/b.ts"]);
  });

  it("ignores no-op and out-of-range indices", async () => {
    await openThree();
    useEditorStore.getState().reorderFiles("ws", 1, 1);
    useEditorStore.getState().reorderFiles("ws", -1, 2);
    useEditorStore.getState().reorderFiles("ws", 0, 3);
    expect(order()).toEqual(["/a.ts", "/b.ts", "/c.ts"]);
  });

  it("does not touch the active path or other workspaces", async () => {
    await openThree();
    useEditorStore.getState().setActive("ws", "/b.ts");
    useEditorStore.getState().reorderFiles("ws", 0, 2);
    expect(useEditorStore.getState().getActivePath("ws")).toBe("/b.ts");
    expect(useEditorStore.getState().getFiles("ws-other")).toEqual([]);
  });
});

describe("editorStore.checkActiveAgainstDisk", () => {
  beforeEach(reset);

  async function openText() {
    readFileChecked.mockResolvedValue({ kind: "text", content: "v1", size: 2, mtime: 100 });
    await useEditorStore.getState().openFile("ws", "/a.ts");
  }

  it("silently reloads a clean buffer when the disk changed", async () => {
    await openText();
    fileMeta.mockResolvedValue({ mtimeMs: 500, size: 4 });
    readFileChecked.mockResolvedValue({ kind: "text", content: "disk", size: 4, mtime: 500 });

    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    expect(readFileChecked).toHaveBeenCalledTimes(2); // open + reload
    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f).toMatchObject({ content: "disk", savedContent: "disk", mtime: 500 });
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(false);
    expect(pushToast).toHaveBeenCalledWith(expect.objectContaining({ level: "info" }));
    expect(useEditorStore.getState().saveConflict).toBeNull();
  });

  it("flags diskStale on a dirty buffer — no write, no reload, no dialog", async () => {
    await openText();
    useEditorStore.getState().setContent("ws", "/a.ts", "local");
    fileMeta.mockResolvedValue({ mtimeMs: 500, size: 2 });

    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f.diskStale).toBe(true);
    expect(f.content).toBe("local");
    expect(readFileChecked).toHaveBeenCalledTimes(1); // only the open — no reload
    expect(writeFile).not.toHaveBeenCalled();
    expect(useEditorStore.getState().saveConflict).toBeNull();
  });

  it("notes a binary's new time and size, so an image on screen is read again (#1890)", async () => {
    readFileChecked.mockResolvedValue({ kind: "binary", size: 10, mtime: 100 });
    await useEditorStore.getState().openFile("ws", "/a.png");
    fileMeta.mockResolvedValue({ mtimeMs: 500, size: 20 });
    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    expect(useEditorStore.getState().getFiles("ws")[0]).toMatchObject({ kind: "binary", mtime: 500, size: 20 });
    fileMeta.mockResolvedValue(null); // Gone: what was read stays.
    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    expect(useEditorStore.getState().getFiles("ws")[0]).toMatchObject({ mtime: 500, size: 20, diskStale: false });
    expect(readFileChecked).toHaveBeenCalledTimes(1);
    expect(pushToast).not.toHaveBeenCalled();
  });

  it("does nothing when the disk mtime matches", async () => {
    await openText();
    fileMeta.mockResolvedValue({ mtimeMs: 100, size: 2 });
    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    expect(readFileChecked).toHaveBeenCalledTimes(1);
    expect(pushToast).not.toHaveBeenCalled();
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale ?? false).toBe(false);
  });

  it("flags diskStale when the file was deleted on disk", async () => {
    await openText();
    fileMeta.mockResolvedValue(null);
    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale).toBe(true);
    expect(readFileChecked).toHaveBeenCalledTimes(1);
  });

  it("typing while the stat is in flight: dirtiness is judged at resolve time — no silent reload", async () => {
    await openText(); // clean buffer, mtime 100

    let resolveMeta!: (v: { mtimeMs: number; size: number }) => void;
    fileMeta.mockReturnValue(new Promise((r) => { resolveMeta = r; }));

    const check = useEditorStore.getState().checkActiveAgainstDisk("ws");
    // The user types while the stat awaits — the buffer is dirty now.
    useEditorStore.getState().setContent("ws", "/a.ts", "typed during stat");

    resolveMeta({ mtimeMs: 500, size: 4 }); // disk changed externally too
    await check;

    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f.content).toBe("typed during stat"); // never clobbered
    expect(f.diskStale).toBe(true);              // quiet signal instead
    expect(readFileChecked).toHaveBeenCalledTimes(1); // only the open — no reload
  });

  it("typing while the silent reload's disk read is in flight: content is not clobbered", async () => {
    await openText(); // clean buffer, mtime 100
    fileMeta.mockResolvedValue({ mtimeMs: 500, size: 4 });

    let resolveRead!: (v: unknown) => void;
    readFileChecked.mockReturnValue(new Promise((r) => { resolveRead = r; }));

    const check = useEditorStore.getState().checkActiveAgainstDisk("ws");
    // Let the stat resolve and the reload start (buffer still clean at the gate).
    await Promise.resolve();
    await Promise.resolve();
    expect(readFileChecked).toHaveBeenCalledTimes(2); // open + reload in flight

    // The user types while the disk read awaits.
    useEditorStore.getState().setContent("ws", "/a.ts", "typed during read");

    resolveRead({ kind: "text", content: "disk", size: 4, mtime: 500 });
    await check;

    const f = useEditorStore.getState().getFiles("ws")[0];
    expect(f.content).toBe("typed during read"); // keystrokes preserved
    expect(f.savedContent).toBe("v1");           // still dirty vs. the old save
    expect(f.diskStale).toBe(true);              // flagged instead of swapped
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(true);
    // No "Reloaded" toast for a reload that did not happen.
    expect(pushToast).not.toHaveBeenCalledWith(expect.objectContaining({ level: "info" }));
  });

  it("clears a stale flag once the disk matches again", async () => {
    await openText();
    useEditorStore.getState().setContent("ws", "/a.ts", "local");
    fileMeta.mockResolvedValue({ mtimeMs: 500, size: 2 });
    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale).toBe(true);

    // External tool restored the tracked state (e.g. checkout back).
    fileMeta.mockResolvedValue({ mtimeMs: 100, size: 2 });
    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale).toBe(false);
  });
});

describe("editorStore — cheap dirty flag while typing", () => {
  beforeEach(reset);

  const openText = async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "v1", size: 2, mtime: 100 });
    await useEditorStore.getState().openFile("ws", "/a.ts");
  };

  it("markEdited lights the dirty flag on the first key and writes nothing after", async () => {
    await openText();
    const listener = vi.fn();
    const unsubscribe = useEditorStore.subscribe(listener);
    for (let i = 0; i < 50; i++) useEditorStore.getState().markEdited("ws", "/a.ts");
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(true);
  });

  it("the synced text decides: typing back to the saved text is clean again", async () => {
    await openText();
    useEditorStore.getState().markEdited("ws", "/a.ts");
    useEditorStore.getState().setContent("ws", "/a.ts", "v1");
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(false);
    useEditorStore.getState().markEdited("ws", "/a.ts");
    useEditorStore.getState().setContent("ws", "/a.ts", "v2");
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(true);
  });

  it("unsynced keystrokes block the silent reload on focus", async () => {
    await openText();
    useEditorStore.getState().markEdited("ws", "/a.ts");
    fileMeta.mockResolvedValue({ mtimeMs: 500, size: 2 });
    await useEditorStore.getState().checkActiveAgainstDisk("ws");
    expect(readFileChecked).toHaveBeenCalledTimes(1); // only the open
    expect(useEditorStore.getState().getFiles("ws")[0].diskStale).toBe(true);
  });

  it("an explicit reload drops the unsynced flag with the edits", async () => {
    await openText();
    useEditorStore.getState().markEdited("ws", "/a.ts");
    readFileChecked.mockResolvedValue({ kind: "text", content: "disk", size: 4, mtime: 200 });
    await useEditorStore.getState().reloadFromDisk("ws", "/a.ts");
    expect(useEditorStore.getState().isDirty("ws", "/a.ts")).toBe(false);
  });
});

describe("editorStore — back/forward trail", () => {
  type Loc = { path: string; anchor: number; head: number; scrollTop?: number };
  let here: Loc | null;

  const text = (path: string) => ({
    path, content: "x", savedContent: "x", lang: "javascript", kind: "text" as const,
    mtime: 1, size: 1, version: 0, diskStale: false,
  });

  /** What EditorPane does on a jump: record, then the cursor lands elsewhere. */
  const jump = (to: Loc) => {
    useEditorStore.getState().recordLocation("ws");
    useEditorStore.setState((s) => ({ activeByWs: { ...s.activeByWs, ws: to.path } }));
    here = to;
  };

  /** What EditorPane does with the reveal: the cursor is now at the target. */
  const land = () => {
    const reveal = useEditorStore.getState().getPendingReveal("ws");
    if (reveal?.restore) here = { path: reveal.path, ...reveal.restore };
    useEditorStore.getState().clearPendingReveal("ws");
    return reveal;
  };

  beforeEach(() => {
    reset();
    useEditorStore.setState({
      filesByWs: { ws: [text("/a.ts"), text("/b.ts"), text("/c.ts")] },
      activeByWs: { ws: "/a.ts" },
    });
    here = { path: "/a.ts", anchor: 3, head: 7, scrollTop: 40 };
    useEditorStore.getState().setLocationProvider("ws", () => here);
  });

  it("definition → definition → back → back returns to the start", async () => {
    jump({ path: "/b.ts", anchor: 10, head: 10, scrollTop: 300 });
    jump({ path: "/c.ts", anchor: 20, head: 25, scrollTop: 900 });

    expect(await useEditorStore.getState().navigateBack("ws")).toBe(true);
    expect(useEditorStore.getState().getActivePath("ws")).toBe("/b.ts");
    expect(land()).toEqual({
      path: "/b.ts", line: 1, restore: { anchor: 10, head: 10, scrollTop: 300 },
    });

    expect(await useEditorStore.getState().navigateBack("ws")).toBe(true);
    expect(useEditorStore.getState().getActivePath("ws")).toBe("/a.ts");
    expect(land()?.restore).toEqual({ anchor: 3, head: 7, scrollTop: 40 });

    // The start of the trail: nothing further back.
    expect(await useEditorStore.getState().navigateBack("ws")).toBe(false);
  });

  it("forward retraces the jumps; a fresh jump clears it", async () => {
    jump({ path: "/b.ts", anchor: 10, head: 10 });
    jump({ path: "/c.ts", anchor: 20, head: 20 });
    await useEditorStore.getState().navigateBack("ws"); land();
    await useEditorStore.getState().navigateBack("ws"); land();

    expect(await useEditorStore.getState().navigateForward("ws")).toBe(true);
    expect(land()?.path).toBe("/b.ts");
    expect(await useEditorStore.getState().navigateForward("ws")).toBe(true);
    expect(land()?.path).toBe("/c.ts");
    expect(await useEditorStore.getState().navigateForward("ws")).toBe(false);

    await useEditorStore.getState().navigateBack("ws"); land();
    jump({ path: "/a.ts", anchor: 0, head: 0 });
    expect(await useEditorStore.getState().navigateForward("ws")).toBe(false);
  });

  it("back within one file restores the selection without switching tabs", async () => {
    jump({ path: "/a.ts", anchor: 90, head: 95 });
    await useEditorStore.getState().navigateBack("ws");
    expect(useEditorStore.getState().getActivePath("ws")).toBe("/a.ts");
    expect(land()?.restore).toMatchObject({ anchor: 3, head: 7 });
  });

  it("recording the same place twice leaves one stop", () => {
    useEditorStore.getState().recordLocation("ws");
    useEditorStore.getState().recordLocation("ws");
    expect(useEditorStore.getState().navByWs.ws.back).toHaveLength(1);
  });

  it("keeps the trail per workspace", async () => {
    jump({ path: "/b.ts", anchor: 1, head: 1 });
    expect(await useEditorStore.getState().navigateBack("other")).toBe(false);
  });

  it("reopens a stop whose tab was closed since", async () => {
    jump({ path: "/b.ts", anchor: 1, head: 1 });
    useEditorStore.getState().closeFile("ws", "/a.ts");
    readFileChecked.mockResolvedValue({ kind: "text", content: "again", size: 5, mtime: 3 });
    expect(await useEditorStore.getState().navigateBack("ws")).toBe(true);
    expect(readFileChecked).toHaveBeenCalledWith("/a.ts");
    expect(useEditorStore.getState().getActivePath("ws")).toBe("/a.ts");
    expect(land()?.restore).toMatchObject({ anchor: 3, head: 7 });
  });

  it("a stop whose file was deleted since says so and is spent", async () => {
    jump({ path: "/b.ts", anchor: 1, head: 1 });
    useEditorStore.getState().closeFile("ws", "/a.ts");
    readFileChecked.mockRejectedValueOnce(new Error("No such file"));

    expect(await useEditorStore.getState().navigateBack("ws")).toBe(false);
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({ level: "info", body: expect.stringContaining("a.ts") }),
    );
    expect(useEditorStore.getState().getPendingReveal("ws")).toBeNull();
    // Spent: Back doesn't retry the dead stop, and Forward returns to where we were.
    expect(useEditorStore.getState().navByWs.ws.back).toHaveLength(0);
    expect(useEditorStore.getState().navByWs.ws.forward).toEqual([
      { path: "/b.ts", anchor: 1, head: 1 },
    ]);
  });

  it("a file:line:col open is a stop, and Back restores past its column reveal", async () => {
    // What App's navigateToFile does for a ⌘P `b.ts:4:2` open.
    useEditorStore.getState().recordLocation("ws");
    await useEditorStore.getState().openFile("ws", "/b.ts", undefined, 4, 2);
    expect(useEditorStore.getState().getPendingReveal("ws")).toEqual({
      path: "/b.ts", line: 4, col: 2,
    });
    land();
    here = { path: "/b.ts", anchor: 12, head: 12 };

    expect(await useEditorStore.getState().navigateBack("ws")).toBe(true);
    const reveal = land();
    expect(reveal?.col).toBeUndefined();
    expect(reveal).toEqual({
      path: "/a.ts", line: 1, restore: { anchor: 3, head: 7, scrollTop: 40 },
    });
  });

  it("a ⌘-click jump's stop is the click point: Back puts the caret there", async () => {
    // Caret on line 10 (offset 3); the reader scrolled away and ⌘-clicked at 900.
    const click = { path: "/a.ts", anchor: 900, head: 900, scrollTop: 4000 };
    readFileChecked.mockResolvedValue({ kind: "text", content: "def", size: 3, mtime: 1 });
    expect(
      await useEditorStore.getState().openAsJump("ws", "/d.ts", { line: 2, from: click }),
    ).toBe(true);
    land();
    here = { path: "/d.ts", anchor: 1, head: 1 };

    await useEditorStore.getState().navigateBack("ws");
    expect(land()?.restore).toEqual({ anchor: 900, head: 900, scrollTop: 4000 });
  });

  it("an open-as-jump takes its stop before the open, and records it after", async () => {
    let resolveRead!: (v: unknown) => void;
    readFileChecked.mockReturnValueOnce(new Promise((r) => { resolveRead = r; }));
    const opening = useEditorStore.getState().openAsJump("ws", "/d.ts");
    // The caret moves while the read is in flight; the stop is where it began.
    here = { path: "/a.ts", anchor: 50, head: 50 };
    expect(useEditorStore.getState().navByWs.ws).toBeUndefined();
    resolveRead({ kind: "text", content: "d", size: 1, mtime: 1 });
    expect(await opening).toBe(true);
    expect(useEditorStore.getState().navByWs.ws.back).toEqual([
      { path: "/a.ts", anchor: 3, head: 7, scrollTop: 40 },
    ]);
  });

  it("declining the large-file confirm leaves no stop", async () => {
    readFileChecked.mockResolvedValue({ kind: "text", content: "big", size: 5_000_000, mtime: 1 });
    const confirm = vi.fn().mockResolvedValue(false);
    expect(await useEditorStore.getState().openAsJump("ws", "/big.ts", { confirm })).toBe(false);
    expect(useEditorStore.getState().navByWs.ws).toBeUndefined();
  });

  it("reopening the file already in front, with no line, adds no stop", async () => {
    expect(await useEditorStore.getState().openAsJump("ws", "/a.ts")).toBe(true);
    expect(useEditorStore.getState().navByWs.ws).toBeUndefined();
    // With a line it does move, so it counts.
    await useEditorStore.getState().openAsJump("ws", "/a.ts", { line: 40 });
    expect(useEditorStore.getState().navByWs.ws.back).toHaveLength(1);
  });

  it("a stop that grew too large to reopen says so", async () => {
    jump({ path: "/b.ts", anchor: 1, head: 1 });
    useEditorStore.getState().closeFile("ws", "/a.ts");
    readFileChecked.mockResolvedValue({ kind: "text", content: "big", size: 5_000_000, mtime: 1 });

    expect(await useEditorStore.getState().navigateBack("ws")).toBe(false);
    expect(pushToast).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Couldn't reopen file",
        body: expect.stringContaining("too large"),
      }),
    );
  });

  it("records nothing while no text file is showing", () => {
    here = null;
    useEditorStore.getState().recordLocation("ws");
    expect(useEditorStore.getState().navByWs.ws).toBeUndefined();
  });
});
