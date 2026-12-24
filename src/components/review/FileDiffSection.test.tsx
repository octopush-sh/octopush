import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, waitFor } from "@testing-library/react";
import { FileDiffSection, fmtRange, pathTail } from "./FileDiffSection";
import { parseFullDiff, type DiffFile } from "../../lib/diffParser";
import { readable } from "../../test-utils/readable";

const { readFileChecked, describeFileVersion } = vi.hoisted(() => ({ readFileChecked: vi.fn(), describeFileVersion: vi.fn() }));
vi.mock("../../lib/ipc", () => ({ ipc: { readFileChecked, describeFileVersion } }));

const file: DiffFile = {
  filePath: "src/a.ts", changeType: "modified", fileHeader: "",
  hunks: [{ header: "@@ -1,1 +1,1 @@", lines: ["@@ -1,1 +1,1 @@","-a","+b"], rawText: "x", additions: 1, deletions: 1,
    rows: [{ kind: "del", text: "a", oldLine: 1, newLine: null }, { kind: "add", text: "b", oldLine: null, newLine: 1 }] }],
};

describe("FileDiffSection", () => {
  beforeEach(() => { readFileChecked.mockReset(); });
  it("shows the file header with its status letter + path, as one card (spec §4.5)", () => {
    const { getByText, getByRole, container } = render(<FileDiffSection file={file} focusedHunk={-1} viewed={false} collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    expect(getByRole("img", { name: "Modified" })).toHaveTextContent("M");
    expect(getByText("src/a.ts")).toBeTruthy();
    const card = container.querySelector("[data-file-card]")!;
    expect(card).toHaveClass("rounded-card", "border-octo-card-edge", "bg-octo-card", "shadow-[var(--lift-card)]");
    // Its header is the card's head strip (the surface ladder).
    expect(card.querySelector(".octo-filehead")).toHaveClass("bg-octo-card-head");
    // Clip, never hidden: a hidden card would be a scroll container, and the
    // hunk headers inside would stop sticking to the diff.
    expect(card).toHaveClass("overflow-clip");
    expect(card).not.toHaveClass("overflow-hidden");
    expect(container.querySelector("[data-collapsed]")!.firstElementChild).toHaveClass("overflow-clip", "min-w-0");
  });
  it("sets M in mute, like the hunk count — status is never brass (#398); new is verdigris, deleted rouge", () => {
    const { getByRole, rerender } = render(<FileDiffSection file={file} focusedHunk={-1} viewed={false} collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    expect(getByRole("img", { name: "Modified" })).toHaveClass("font-mono", "text-octo-mute");
    expect(getByRole("img", { name: "Modified" })).not.toHaveClass("text-octo-brass");
    for (const [changeType, name, letter, ink] of [["new", "New file", "N", "text-octo-verdigris"], ["deleted", "Deleted", "D", "text-octo-rouge"]] as const) {
      rerender(<FileDiffSection file={{ ...file, changeType }} focusedHunk={-1} viewed={false} collapsed={false}
        onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
      expect(getByRole("img", { name })).toHaveTextContent(letter);
      expect(getByRole("img", { name })).toHaveClass(ink);
    }
  });
  it("a binary's card says what the file is, in place of 0 hunks, for each source the diff can have (#1890)", async () => {
    const zip = { id: "9", size: 2048, kind: "ZIP archive", lfs: false, preview: "none", mime: null, width: null, height: null };
    const [bin] = parseFullDiff("diff --git a/a.zip b/a.zip\nindex 1111111..2222222 100644\nBinary files a/a.zip and b/a.zip differ\n");
    const props = { file: bin, root: "/ws", focusedHunk: -1, viewed: false, collapsed: false,
      onAccept: () => {}, onReject: () => {}, onWhy: () => {}, onToggleViewed: () => {}, onToggleCollapsed: () => {} };
    const asked = () => describeFileVersion.mock.calls.map(([ws, v]) => [ws, v.id, v.onDisk]);
    for (const [source, onDisk] of [[{}, true], [{ readOnly: true }, false], [{ revertOnly: true }, false]] as const) {
      describeFileVersion.mockReset().mockResolvedValue(zip);
      const { container, findByText, unmount } = render(<FileDiffSection {...props} {...source} />);
      expect(await findByText("ZIP archive")).toBeInTheDocument();
      expect(container.querySelector(".octo-demote-hunks")).toHaveTextContent("Binary");
      expect(container).not.toHaveTextContent("0 hunks");
      // Only the working tree's new side is the file on disk.
      expect(asked()).toEqual([["/ws", "1111111", false], ["/ws", "2222222", onDisk]]);
      unmount();
    }
  });
  it("a moved image's card says where from, never an empty body (#1890)", () => {
    const [moved] = parseFullDiff("diff --git a/old.png b/new.png\nsimilarity index 100%\nrename from old.png\nrename to new.png\nBinary files a/old.png and b/new.png differ\n");
    const { container, getByText } = render(<FileDiffSection file={moved} root="/ws" readOnly focusedHunk={-1} viewed={false} collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    expect(container.querySelector(".octo-demote-hunks")).toHaveTextContent("Renamed");
    expect(getByText("Renamed from old.png. Its content is the same.")).toBeInTheDocument();
  });
  it("Mark as viewed is an icon with a name and a title; once viewed it is pressed, in verdigris", () => {
    const onToggleViewed = vi.fn();
    const { getByRole, rerender } = render(<FileDiffSection file={file} focusedHunk={-1} viewed={false} collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={onToggleViewed} onToggleCollapsed={()=>{}} />);
    const mark = getByRole("button", { name: "Mark as viewed" });
    expect(mark).toHaveAttribute("title", "Mark as viewed (v)");
    expect(mark).toHaveAttribute("aria-pressed", "false");
    expect(mark).toHaveAttribute("data-tour", "review-file-viewed");
    mark.click();
    expect(onToggleViewed).toHaveBeenCalled();
    rerender(<FileDiffSection file={file} focusedHunk={-1} viewed collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={onToggleViewed} onToggleCollapsed={()=>{}} />);
    const viewed = getByRole("button", { name: "Viewed" });
    expect(viewed).toHaveAttribute("aria-pressed", "true");
    expect(viewed).toHaveClass("text-octo-verdigris");
  });
  it("Changed by (#1477): a muted line names the stage, or says no stage changed it; none without a crew record", () => {
    const props = { file, focusedHunk: -1, viewed: false, collapsed: false,
      onAccept: () => {}, onReject: () => {}, onWhy: () => {}, onToggleViewed: () => {}, onToggleCollapsed: () => {} };
    const { queryByTestId, getByTestId, rerender } = render(<FileDiffSection {...props} />);
    expect(queryByTestId("review-file-changed-by")).toBeNull();
    const by = { last: { stage: "implement", model: "claude-haiku-5-5", loop: 2, task: null, commit: null }, earlier: [] };
    rerender(<FileDiffSection {...props} changedBy={by} changedByTour />);
    const line = getByTestId("review-file-changed-by");
    expect(line).toHaveTextContent("implement · claude-haiku-5-5 · loop 2");
    expect(line).toHaveClass("font-mono", "text-octo-mute");
    expect(line).toHaveAttribute("data-tour", "review-file-changed-by");
    expect(line.getAttribute("title")).toContain("Anthropic");
    rerender(<FileDiffSection {...props} changedBy={null} />);
    expect(getByTestId("review-file-changed-by")).toHaveTextContent("changed outside the crew");
    expect(getByTestId("review-file-changed-by")).not.toHaveClass("font-mono");
    expect(getByTestId("review-file-changed-by")).not.toHaveAttribute("data-tour");
  });
  it("names the hunk's range as `Lines a–b`, keeping both sides in the title", () => {
    expect(fmtRange("@@ -12,7 +12,9 @@ fn")).toEqual({ label: "Lines 12–20", title: "Lines 12–18 before, 12–20 after" });
    expect(fmtRange("@@ -1 +1 @@")).toEqual({ label: "Line 1", title: "Line 1 before, 1 after" });
    expect(fmtRange("@@ -0,0 +1,3 @@")).toEqual({ label: "Lines 1–3", title: "New lines 1–3" });
    expect(fmtRange("@@ -5,2 +4,0 @@")).toEqual({ label: "Lines 5–6 (removed)", title: "Removed lines 5–6" });
    expect(fmtRange("not a header")).toEqual({ label: "not a header", title: "not a header" });
  });
  it("draws the Why? drawer under the header of the hunk that asked, and marks it open", () => {
    const { getByTestId, getByRole } = render(<FileDiffSection file={file} focusedHunk={-1} viewed={false} collapsed={false}
      whyHunk={0} whyDrawer={<div data-testid="why" />}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    const header = getByRole("button", { name: /why this change/i }).closest("[data-hunk-header]")!;
    expect(header.nextElementSibling).toBe(getByTestId("why"));
    expect(getByRole("button", { name: /why this change/i })).toHaveAttribute("aria-expanded", "true");
  });
  it("middle-truncates a long path with the file name pinned and the full path in its title", () => {
    const long = { ...file, filePath: "src-tauri/src/very/deep/module/sync.rs" };
    const { container, getByTitle } = render(<FileDiffSection file={long} focusedHunk={-1} viewed={false} collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    // Full path in the DOM; the only extra glyph is the aria-hidden `…`.
    expect(readable(getByTitle(long.filePath))).toBe(long.filePath);
    expect(container.querySelector(".octo-midtrunc-tail")?.textContent).toContain("/sync.rs");
  });
  it("gives the path box a definite width to elide into, long or short (#868)", () => {
    // A cell sized from its own text (`flex min-w-0` alone) left WebKit cutting
    // the head (`src-tauri`) with no ellipsis; the cell must grow into the row.
    for (const filePath of ["src-tauri/src/sync.rs", "src-tauri/a.rs"]) {
      const { container, getByTitle, unmount } = render(<FileDiffSection file={{ ...file, filePath }} focusedHunk={-1} viewed={false} collapsed={false}
        onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
      const cell = getByTitle(filePath);
      expect(cell).toHaveClass("flex", "min-w-0", "flex-1");
      expect(cell.parentElement).toBe(container.querySelector(".octo-filehead"));
      // The MidTruncate box is the cell's only child, so the cell is its width anchor.
      expect(cell.children).toHaveLength(1);
      expect(cell.firstElementChild!.className).toMatch(/^octo-midtrunc(-whole)?$/);
      unmount();
    }
  });
  it("cuts the path's head on its own ellipsis, never left held at clip (#872)", () => {
    // Safari's audit found the `src-tauri` head cut with no ellipsis. The head
    // is `.octo-midtrunc-head` (ellipsis); the measuring hold is its inline
    // style and must be gone once the pass ends.
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal("requestAnimationFrame", (cb: FrameRequestCallback) => frames.push(cb));
    const rect = vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(function (this: Element) {
      const width = this.classList.contains("octo-midtrunc-head") ? 30 : 0;
      return { left: 0, right: width, top: 0, bottom: 0, width, height: 0 } as DOMRect;
    });
    const realRange = Range.prototype.getBoundingClientRect;
    Range.prototype.getBoundingClientRect = function (this: Range) {
      const w = (this.endOffset - this.startOffset) * 7;
      return { left: 0, right: w, top: 0, bottom: 0, width: w, height: 0 } as DOMRect;
    };
    try {
      const filePath = "src-tauri/src/sync.rs";
      const { getByTitle } = render(<FileDiffSection file={{ ...file, filePath }} focusedHunk={-1} viewed={false} collapsed={false}
        onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
      act(() => frames.splice(0).forEach((cb) => cb(0)));
      const box = getByTitle(filePath).querySelector(":scope > .octo-midtrunc")!;
      const head = box.querySelector<HTMLElement>(":scope > .octo-midtrunc-head")!;
      expect(head).toHaveTextContent(/^src-tauri$/);
      expect(head.className).toBe("octo-midtrunc-head");
      expect(box).toHaveAttribute("data-elided");
      expect(box).not.toHaveAttribute("data-measuring");
      expect(head.style.textOverflow).toBe("");
      expect(box.querySelector(":scope > .octo-midtrunc-tail")).toHaveTextContent("/src/sync.rs");
    } finally {
      Range.prototype.getBoundingClientRect = realRange;
      rect.mockRestore();
      vi.unstubAllGlobals();
    }
  });
  it("renders a short path as one nowrap line, not a bare string in the flex row", () => {
    const { getByText } = render(<FileDiffSection file={{ ...file, filePath: "src-tauri/a.rs" }} focusedHunk={-1} viewed={false} collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    expect(getByText("src-tauri/a.rs")).toHaveClass("octo-midtrunc-whole");
  });
  it("keeps the meta whole: hunk count is a demotion rung, mark viewed never shrinks", () => {
    const { getByText, container } = render(<FileDiffSection file={file} focusedHunk={-1} viewed={false} collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    expect(container.querySelector(".octo-filehead")).toBeTruthy();
    expect(getByText("1 hunk")).toHaveClass("octo-demote", "octo-demote-hunks");
    expect(container.querySelector('[data-tour="review-file-viewed"]')).toHaveClass("flex-none");
  });
  it("pins at least the file name and its slash", () => {
    expect(pathTail("a/b.rs")).toBe(12);
    expect(pathTail("src/components/a-really-long-component-name.tsx")).toBe(33);
  });
  it("collapses content when collapsed", () => {
    const { container } = render(<FileDiffSection file={file} focusedHunk={-1} viewed collapsed
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    // grid-rows 0fr collapse: the content wrapper has grid-template-rows 0fr — assert the collapse container exists with the collapsed style
    expect(container.querySelector('[data-collapsed="true"]')).toBeTruthy();
  });
  it("reads the file on disk so a hunk inside a Javadoc is coloured as comment", async () => {
    const java = ["class A {", "  /**", "   * Adds.", "   * @param x the x", "   */", "  int add(int x) { return x; }", "}", ""].join("\n");
    readFileChecked.mockResolvedValue({ kind: "text", content: java, size: java.length, mtime: 0 });
    const [jf] = parseFullDiff([
      "diff --git a/A.java b/A.java", "--- a/A.java", "+++ b/A.java",
      "@@ -4,2 +4,2 @@", "-   * @param x an x", "+   * @param x the x", "    */", "",
    ].join("\n"));
    const { container } = render(<FileDiffSection file={jf} workspacePath="/w" focusedHunk={-1} viewed={false} collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    expect(readFileChecked).toHaveBeenCalledWith("/w/A.java", expect.any(Number));
    await waitFor(() => {
      const rows = container.querySelectorAll('[data-diff-row]');
      for (const row of Array.from(rows).slice(0, 2)) {
        expect(row.querySelector(".tok-cmt")?.textContent).toContain("@param");
      }
    });
  });

  const javaDisk = ["class A {", "  /**", "   * Adds.", "   * @param x the x", "   */", "  int add(int x) { return x; }", "}", ""].join("\n");
  const javaFile = () => parseFullDiff([
    "diff --git a/A.java b/A.java", "--- a/A.java", "+++ b/A.java",
    "@@ -4,2 +4,2 @@", "-   * @param x an x", "+   * @param x the x", "    */", "",
  ].join("\n"))[0];
  const renderJava = (jf: DiffFile, opts: { workspacePath?: string; collapsed?: boolean } = { workspacePath: "/w" }) =>
    render(<FileDiffSection file={jf} workspacePath={opts.workspacePath} focusedHunk={-1} viewed={false} collapsed={opts.collapsed ?? false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
  const rowTexts = (c: HTMLElement) => Array.from(c.querySelectorAll("[data-diff-row] code")).map((n) => n.textContent);
  // Whole-file tokens: both changed rows sit inside the Javadoc. The hunk's
  // own context has no `/**`, so its fallback tokens are not comments.
  const javadocRows = (c: HTMLElement) =>
    Array.from(c.querySelectorAll("[data-diff-row]")).slice(0, 2)
      .every((r) => r.querySelector(".tok-cmt")?.textContent?.includes("@param") ?? false);
  const exactRows = ["   * @param x an x", "   * @param x the x", "   */"];

  it("falls back to hunk context when the read rejects, rows intact", async () => {
    readFileChecked.mockRejectedValue(new Error("gone"));
    const { container } = renderJava(javaFile());
    await act(async () => { await Promise.resolve(); });
    expect(readFileChecked).toHaveBeenCalledTimes(1);
    expect(rowTexts(container)).toEqual(exactRows);
    expect(javadocRows(container)).toBe(false);
  });
  it.each([
    [{ kind: "tooLarge", size: 2_000_000 }],
    [{ kind: "binary", size: 10, mtime: 0 }],
  ])("falls back to hunk context when the read resolves %o", async (result) => {
    readFileChecked.mockResolvedValue(result);
    const { container } = renderJava(javaFile());
    await act(async () => { await Promise.resolve(); });
    expect(readFileChecked).toHaveBeenCalledTimes(1);
    expect(rowTexts(container)).toEqual(exactRows);
    expect(javadocRows(container)).toBe(false);
  });
  it("shows hunk-context tokens while the read is pending, then whole-file tokens", async () => {
    let resolve!: (v: unknown) => void;
    readFileChecked.mockReturnValue(new Promise((r) => { resolve = r; }));
    const { container } = renderJava(javaFile());
    expect(rowTexts(container)).toEqual(exactRows);
    expect(javadocRows(container)).toBe(false);
    await act(async () => { resolve({ kind: "text", content: javaDisk, size: javaDisk.length, mtime: 0 }); });
    await waitFor(() => expect(javadocRows(container)).toBe(true));
    expect(rowTexts(container)).toEqual(exactRows);
  });
  it("does not read the file while collapsed", () => {
    renderJava(javaFile(), { workspacePath: "/w", collapsed: true });
    expect(readFileChecked).not.toHaveBeenCalled();
  });
  it("does not read the file without a workspace path", () => {
    const { container } = renderJava(javaFile(), {});
    expect(readFileChecked).not.toHaveBeenCalled();
    expect(rowTexts(container)).toEqual(exactRows);
  });
  it("colours rows once a cold grammar lands, and on the first render once warm", async () => {
    // Go appears nowhere else in this file, so its grammar starts cold.
    const [gf] = parseFullDiff([
      "diff --git a/main.go b/main.go", "new file mode 100644", "--- /dev/null", "+++ b/main.go",
      "@@ -0,0 +1,1 @@", "+func main() {}", "",
    ].join("\n"));
    const goRender = () => render(<FileDiffSection file={gf} focusedHunk={-1} viewed={false} collapsed={false}
      onAccept={()=>{}} onReject={()=>{}} onWhy={()=>{}} onToggleViewed={()=>{}} onToggleCollapsed={()=>{}} />);
    const keyword = (c: HTMLElement) => c.querySelector("[data-diff-row] .tok-kw")?.textContent;

    const cold = goRender();
    expect(keyword(cold.container)).toBeUndefined();
    await waitFor(() => expect(keyword(cold.container)).toBe("func"));
    cold.unmount();

    const warm = goRender();
    expect(keyword(warm.container)).toBe("func");
  });
  it.each(["new", "deleted"] as const)("does not read the file for a %s file", (changeType) => {
    renderJava({ ...javaFile(), changeType });
    expect(readFileChecked).not.toHaveBeenCalled();
  });
});
