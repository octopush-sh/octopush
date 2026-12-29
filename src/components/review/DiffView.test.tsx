import { describe, it, expect, vi, beforeEach } from "vitest";

const { pushToastMock } = vi.hoisted(() => ({ pushToastMock: vi.fn() }));
vi.mock("../Toasts", () => ({ pushToast: pushToastMock }));
import { render, fireEvent } from "@testing-library/react";
import { DiffView, keyboardHelpLine } from "./DiffView";
import { ModalShell } from "../ModalShell";
import { useReviewComments } from "../../stores/reviewCommentsStore";
import type { DiffFile } from "../../lib/diffParser";

const files: DiffFile[] = [{
  filePath: "src/a.ts", changeType: "modified", fileHeader: "",
  hunks: [{ header: "@@ -1 +1 @@", lines: [], rawText: "x", additions: 1, deletions: 0,
    rows: [{ kind: "add", text: "b", oldLine: null, newLine: 1 }] }],
}];

describe("DiffView", () => {
  it("leaves the accept / reject keys out of the ? help in the read-only view (#903)", () => {
    expect(keyboardHelpLine(false)).toContain("a accept · x reject · A file");
    expect(keyboardHelpLine(true)).not.toMatch(/\ba accept|x reject|A file/);
    const { getByRole } = render(
      <DiffView files={files} readOnly workspacePath="/w" onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />,
    );
    fireEvent.keyDown(window, { key: "?" });
    const help = getByRole("dialog", { name: "Keyboard shortcuts" });
    expect(help.textContent).not.toContain("accept");
    expect(help.textContent).toContain("w why");
  });
  it("pressing o opens the focused hunk's file at its first changed new-file line", () => {
    const withContext: DiffFile[] = [{
      filePath: "src/a.ts", changeType: "modified", fileHeader: "",
      hunks: [{ header: "@@ -4,2 +4,3 @@", lines: [], rawText: "x", additions: 1, deletions: 0,
        rows: [
          { kind: "context", text: "a", oldLine: 4, newLine: 4 },
          { kind: "add", text: "b", oldLine: null, newLine: 5 },
        ] }],
    }];
    const onOpen = vi.fn();
    render(<DiffView files={withContext} workspacePath="/w" onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={onOpen} />);
    fireEvent.keyDown(window, { key: "o" });
    expect(onOpen).toHaveBeenCalledWith("src/a.ts", 5);
  });
  it("the keys still act from an image's slider, but not from a field (#1890)", () => {
    const onAccept = vi.fn();
    render(<DiffView files={files} workspacePath="/w" onAccept={onAccept} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />);
    const region = document.querySelector("[data-diff-scroll]")!;
    const input = (type: string) => {
      const el = Object.assign(document.createElement("input"), { type });
      region.append(el);
      el.focus();
      return el;
    };
    fireEvent.keyDown(input("text"), { key: "a" });
    expect(onAccept).not.toHaveBeenCalled();
    const slider = input("range");
    fireEvent.keyDown(slider, { key: "a" });
    expect(onAccept).toHaveBeenCalledWith("src/a.ts", 0);
    // ← and → stay the slider's.
    expect(fireEvent.keyDown(slider, { key: "ArrowRight" })).toBe(true);
  });
  it("no key reaches the diff under a dialog, even with the focus on the page: x rejects nothing (#1890)", () => {
    const [onAccept, onReject] = [vi.fn(), vi.fn()];
    render(<DiffView files={files} workspacePath="/w" onAccept={onAccept} onReject={onReject} onWhy={vi.fn()} onOpen={vi.fn()} />);
    const dialog = render(<ModalShell onClose={vi.fn()} ariaLabel="An image"><p /></ModalShell>);
    (document.activeElement as HTMLElement).blur();
    expect(document.body).toHaveFocus();
    for (const key of ["x", "a", "A"]) fireEvent.keyDown(document.body, { key });
    expect(onReject).not.toHaveBeenCalled();
    expect(onAccept).not.toHaveBeenCalled();
    dialog.unmount();
    fireEvent.keyDown(document.body, { key: "x" });
    expect(onReject).toHaveBeenCalledWith("src/a.ts", 0);
  });
  it("renders a section per file", () => {
    const { getByText } = render(<DiffView files={files} workspacePath="/w" onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />);
    expect(getByText("src/a.ts")).toBeTruthy();
  });
  it("gives a changed file with no lines in the diff its own card, saying why (#1407)", () => {
    const onOpen = vi.fn();
    const unshown = [
      { path: "src/components/settings/AccountPane.tsx", status: "modified" as const, why: "Past the diff's 1 MB limit, so its lines aren't shown." },
      { path: "src/gone.ts", status: "deleted" as const, why: "Git lists this file as changed, but its diff has no lines." },
    ];
    const { container, getByText, getAllByRole } = render(
      <DiffView files={files} unshown={unshown} workspacePath="/w" onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={onOpen} />,
    );
    // One card per changed file: the diff's, then the two it has no lines for.
    expect(container.querySelectorAll("[data-file-card]")).toHaveLength(3);
    expect(getByText("Past the diff's 1 MB limit, so its lines aren't shown.")).toHaveAttribute("data-tour", "review-file-no-lines");
    // A deleted file has nothing to open.
    const open = getAllByRole("button", { name: "Open the file" });
    expect(open).toHaveLength(1);
    // The ghost action beside the line (#1470).
    expect(open[0]).toHaveAttribute("data-variant", "ghost");
    fireEvent.click(open[0]);
    expect(onOpen).toHaveBeenCalledWith("src/components/settings/AccountPane.tsx", 1);
  });
  it("gives a folder entry's card no Open the file button (#1407)", () => {
    const unshown = [{ path: "vendor/", status: "new" as const, why: "A new folder the diff doesn't list file by file." }];
    const { container, getByText, queryByRole } = render(
      <DiffView files={[]} unshown={unshown} workspacePath="/w" onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />,
    );
    expect(container.querySelectorAll("[data-file-card]")).toHaveLength(1);
    expect(getByText("A new folder the diff doesn't list file by file.")).toBeTruthy();
    expect(queryByRole("button", { name: "Open the file" })).toBeNull();
  });
  it("shows a file whose lines are still on their way as reading, not as a bare sentence (#1470)", () => {
    const unshown = [{ path: "src/AccountPane.tsx", status: "modified" as const, why: "Reading this file's changes…", reading: true }];
    const { getByTestId, getByRole } = render(
      <DiffView files={files} unshown={unshown} workspacePath="/w" onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />,
    );
    const reading = getByTestId("review-file-reading");
    expect(reading).toHaveAttribute("role", "status");
    expect(reading).toHaveAttribute("aria-busy", "true");
    expect(reading).toHaveAttribute("data-tour", "review-file-no-lines");
    expect(reading).toHaveTextContent("Reading this file's changes…");
    // It fades in after a beat, so a diff that lands at once never flashes it.
    expect(reading).toHaveClass("octo-fade-in");
    expect(reading.style.animationDelay).toBe("120ms");
    expect(getByRole("button", { name: "Open the file" })).toHaveAttribute("data-variant", "ghost");
  });
  it("shows the cards instead of the empty state when no changed file has lines (#1407)", () => {
    const unshown = [{ path: "notes.md", status: "modified" as const, why: "Git lists this file as changed, but its diff has no lines." }];
    const props = { workspacePath: "/w", onAccept: vi.fn(), onReject: vi.fn(), onWhy: vi.fn(), onOpen: vi.fn() };
    const { container, getByText, rerender } = render(<DiffView files={[]} unshown={unshown} {...props} />);
    expect(container.querySelectorAll("[data-file-card]")).toHaveLength(1);
    expect(getByText("Git lists this file as changed, but its diff has no lines.")).toBeTruthy();
    // Still loading or failed: that state wins over cards from a stale status.
    rerender(<DiffView files={[]} unshown={unshown} status="loading" {...props} />);
    expect(container.querySelectorAll("[data-file-card]")).toHaveLength(0);
  });
  describe("viewed marks", () => {
    const hunk = (text: string, header = "@@ -1 +1 @@") => ({
      header, lines: [], rawText: "x", additions: 1, deletions: 0,
      rows: [{ kind: "add" as const, text, oldLine: null, newLine: 1 }],
    });
    const file = (path: string, ...texts: string[]): DiffFile => ({
      filePath: path, changeType: "modified", fileHeader: "", hunks: texts.map((t) => hunk(t)),
    });
    const view = (fs: DiffFile[], ws = "/w", onViewedChange = vi.fn()) => (
      <DiffView files={fs} workspacePath={ws} onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} onViewedChange={onViewedChange} />
    );
    const section = (c: HTMLElement, path: string) =>
      c.querySelector(`[id="review-file-${encodeURIComponent(path)}"]`) as HTMLElement;
    const collapsedOf = (c: HTMLElement, path: string) =>
      section(c, path).querySelector("[data-collapsed]")!.getAttribute("data-collapsed");

    // The mark is an icon button: "Mark as viewed", then pressed and named
    // "Viewed" once marked.
    const markIn = (c: HTMLElement, path: string) =>
      section(c, path).querySelector('[data-tour="review-file-viewed"]') as HTMLElement;

    it("drops the mark, expands the file and shows the chip when its hunks change", () => {
      const onViewedChange = vi.fn();
      const { container, getByRole, getByText, queryByText, rerender } = render(view([file("src/a.ts", "one")], "/w", onViewedChange));
      fireEvent.click(getByRole("button", { name: "Mark as viewed" }));
      expect(getByRole("button", { name: "Viewed" })).toHaveAttribute("aria-pressed", "true");
      expect(collapsedOf(container, "src/a.ts")).toBe("true");

      rerender(view([file("src/a.ts", "one", "two")], "/w", onViewedChange));
      expect(markIn(container, "src/a.ts")).toHaveAttribute("aria-pressed", "false");
      expect(markIn(container, "src/a.ts")).toHaveAccessibleName("Mark as viewed");
      expect(collapsedOf(container, "src/a.ts")).toBe("false");
      expect(getByText("Changed since viewed").getAttribute("title")).toBe(
        "This file changed after you marked it viewed",
      );
      expect(onViewedChange).toHaveBeenLastCalledWith("src/a.ts", false);

      // Re-marking clears the chip.
      fireEvent.click(getByRole("button", { name: "Mark as viewed" }));
      expect(queryByText("Changed since viewed")).toBeNull();
      expect(markIn(container, "src/a.ts")).toHaveAttribute("aria-pressed", "true");
    });

    it("a binary, which has no hunks, drops its mark when either version changes (#1890)", () => {
      const image = (ids: string): DiffFile => ({
        filePath: "a.png", changeType: "modified", hunks: [],
        fileHeader: `diff --git a/a.png b/a.png\nindex ${ids} 100644\nBinary files a/a.png and b/a.png differ\n`,
      });
      const { container, queryByText, getByText, rerender } = render(view([image("1111111..2222222")]));
      fireEvent.click(markIn(container, "a.png"));
      rerender(view([image("1111111..2222222")]));
      expect(queryByText("Changed since viewed")).toBeNull();
      rerender(view([image("1111111..3333333")]));
      expect(getByText("Changed since viewed")).toBeInTheDocument();
      expect(collapsedOf(container, "a.png")).toBe("false");
    });

    it("in a diff of only binaries the card takes the focus: v, Space and o act on it (#2018)", () => {
      const binary = (path: string, changeType: DiffFile["changeType"] = "modified"): DiffFile => ({
        filePath: path, changeType, hunks: [],
        fileHeader: `diff --git a/${path} b/${path}\nindex 1111111..2222222 100644\nBinary files a/${path} and b/${path} differ\n`,
      });
      const [onOpen, onAccept, onWhy] = [vi.fn(), vi.fn(), vi.fn()];
      const props = { workspacePath: "/w", onAccept, onReject: vi.fn(), onWhy, onOpen };
      const { container } = render(<DiffView files={[binary("a.png"), binary("b.zip", "deleted")]} {...props} />);
      const head = (path: string) => section(container, path).querySelector("[data-card-focused]");
      expect(head("a.png")).toHaveAttribute("data-card-focused", "true");
      expect(head("a.png")).toHaveAttribute("data-tour", "review-file-card-focus");

      fireEvent.keyDown(window, { key: "v" });
      expect(markIn(container, "a.png")).toHaveAttribute("aria-pressed", "true");
      expect(collapsedOf(container, "a.png")).toBe("true");
      fireEvent.keyDown(window, { key: " " });
      expect(collapsedOf(container, "a.png")).toBe("false");
      fireEvent.keyDown(window, { key: "o" });
      expect(onOpen).toHaveBeenCalledWith("a.png", 1);
      // No hunk to accept or ask about.
      for (const key of ["a", "w"]) fireEvent.keyDown(window, { key });
      expect(onAccept).not.toHaveBeenCalled();
      expect(onWhy).not.toHaveBeenCalled();

      // j moves to the next card; a deleted file has nothing to open.
      fireEvent.keyDown(window, { key: "j" });
      expect(head("a.png")).toHaveAttribute("data-card-focused", "false");
      expect(head("b.zip")).toHaveAttribute("data-card-focused", "true");
      fireEvent.keyDown(window, { key: "o" });
      expect(onOpen).toHaveBeenCalledTimes(1);
    });

    it("keeps marks on unchanged files across a refetch, and after a hunk leaves", () => {
      const { container, queryByText, rerender } = render(
        view([file("src/a.ts", "one", "two"), file("src/b.ts", "b")]),
      );
      fireEvent.click(markIn(container, "src/a.ts"));
      // A fresh array with the same content, then the same file minus an accepted hunk
      // (its header shifted) — neither is a new change.
      rerender(view([file("src/a.ts", "one", "two"), file("src/b.ts", "b", "b2")]));
      rerender(view([
        { ...file("src/a.ts"), hunks: [hunk("two", "@@ -3 +3 @@")] },
        file("src/b.ts", "b", "b2"),
      ]));
      expect(markIn(container, "src/a.ts")).toHaveAttribute("aria-pressed", "true");
      expect(markIn(container, "src/a.ts")).toHaveAccessibleName("Viewed");
      expect(collapsedOf(container, "src/a.ts")).toBe("true");
      expect(queryByText("Changed since viewed")).toBeNull();
    });

    it("resets marks when the workspace changes", () => {
      const fs = [file("src/a.ts", "one")];
      const { container, getByRole, queryByText, rerender } = render(view(fs, "/w1"));
      fireEvent.click(getByRole("button", { name: "Mark as viewed" }));
      rerender(view(fs, "/w2"));
      expect(markIn(container, "src/a.ts")).toHaveAttribute("aria-pressed", "false");
      expect(queryByText("Changed since viewed")).toBeNull();
    });
  });
  describe("loading and error (#1352)", () => {
    const empty = (status?: "loading" | "error", onRetry = vi.fn()) => (
      <DiffView files={[]} status={status} onRetry={onRetry} workspacePath="/w" onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />
    );
    it("shows the loading card with skeleton rows, never a spinner, in place of the empty state", () => {
      const { getByTestId, getByText, queryByText, container } = render(empty("loading"));
      const card = getByTestId("review-diff-loading");
      expect(card).toHaveAttribute("aria-busy", "true");
      expect(card).toHaveClass("rounded-card", "bg-octo-panel");
      expect(getByText("Reading the diff…")).toHaveClass("octo-label");
      expect(card.querySelectorAll("div[aria-hidden]").length).toBe(3);
      expect(container.querySelector(".animate-spin")).toBeNull();
      expect(queryByText("Nothing to review.")).toBeNull();
    });
    it("says git couldn't read the diff, and Read it again asks for it", () => {
      const onRetry = vi.fn();
      const { getByRole, getByText } = render(empty("error", onRetry));
      expect(getByText("Couldn't read the diff")).toHaveClass("octo-label", "text-octo-rouge");
      expect(getByText("Git didn't answer for this worktree.")).toBeInTheDocument();
      const again = getByRole("button", { name: "Read it again" });
      expect(again).toHaveAttribute("data-variant", "ghost");
      fireEvent.click(again);
      expect(onRetry).toHaveBeenCalled();
    });
    it("shows the files, not the status, once there are some", () => {
      const { getByText, queryByTestId } = render(
        <DiffView files={files} status="loading" workspacePath="/w" onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />,
      );
      expect(getByText("src/a.ts")).toBeTruthy();
      expect(queryByTestId("review-diff-loading")).toBeNull();
    });
  });
  describe("ask for a change (#956)", () => {
    const two: DiffFile[] = [{
      filePath: "src/a.ts", changeType: "modified", fileHeader: "",
      hunks: [{ header: "@@ -4,2 +4,3 @@", lines: [], rawText: "x", additions: 2, deletions: 0,
        rows: [
          { kind: "context", text: "a", oldLine: 4, newLine: 4 },
          { kind: "add", text: "b", oldLine: null, newLine: 5 },
          { kind: "add", text: "c", oldLine: null, newLine: 6 },
        ] }],
    }];
    const view = (fs: DiffFile[], readOnly = false, ws = "w1") => (
      <DiffView files={fs} workspacePath={`/${ws}`} workspaceId={ws} readOnly={readOnly} onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />
    );
    beforeEach(() => useReviewComments.setState({ byWs: {}, liveByWs: {}, draftByWs: {} }));

    it("⌥↓ / ⌥↑ in the field pick a line, and with ⇧ extend the range (#1051)", () => {
      const { getByLabelText, getByText, container } = render(view(two));
      fireEvent.keyDown(window, { key: "m" });
      const field = getByLabelText("What should change");
      fireEvent.change(field, { target: { value: "Half a tho" } });
      fireEvent.keyDown(field, { key: "ArrowDown", altKey: true });
      expect(getByText("src/a.ts:4")).toBeTruthy();
      fireEvent.keyDown(field, { key: "ArrowDown", altKey: true });
      expect(getByText("src/a.ts:5")).toBeTruthy();
      fireEvent.keyDown(field, { key: "ArrowDown", altKey: true, shiftKey: true });
      expect(getByText("src/a.ts:5–6")).toBeTruthy();
      expect(container.querySelectorAll("[data-picked]")).toHaveLength(2);
      // The field keeps the focus and the note; ⌘⏎ adds the picked lines.
      expect(document.activeElement).toBe(field);
      fireEvent.keyDown(field, { key: "Enter", metaKey: true });
      expect(useReviewComments.getState().byWs.w1).toEqual([
        expect.objectContaining({ startLine: 5, endLine: 6, quote: ["+b", "+c"], note: "Half a tho" }),
      ]);
    });

    it("a plain arrow in the field stays the field's", () => {
      const { getByLabelText, getByText } = render(view(two));
      fireEvent.keyDown(window, { key: "m" });
      const field = getByLabelText("What should change");
      expect(fireEvent.keyDown(field, { key: "ArrowDown" })).toBe(true);
      expect(getByText("src/a.ts:4–6")).toBeTruthy();
    });

    it("keeps a half-typed note in its workspace while the view shows another (#1051)", () => {
      pushToastMock.mockClear();
      // As App feeds it: on a switch the old workspace's diff stays for a
      // render, then the diff is empty until the new one is fetched.
      const at = (ws: string, fs: DiffFile[], diffWs: string | null) => (
        <DiffView files={fs} workspacePath={`/${ws}`} workspaceId={ws} diffWorkspaceId={diffWs} onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />
      );
      // w2 changed the same path elsewhere: its hunk is not the draft's.
      const other: DiffFile[] = [{ ...two[0], hunks: [{ ...two[0].hunks[0], header: "@@ -40 +40 @@", rawText: "other",
        rows: [{ kind: "add", text: "q", oldLine: null, newLine: 40 }] }] }];
      const { getByLabelText, getByText, queryByLabelText, rerender } = render(at("w1", two, "w1"));
      fireEvent.keyDown(window, { key: "m" });
      const field = getByLabelText("What should change");
      fireEvent.change(field, { target: { value: "Half a tho" } });
      fireEvent.keyDown(field, { key: "ArrowDown", altKey: true });
      rerender(at("w2", two, "w1"));
      rerender(at("w2", [], null));
      rerender(at("w2", other, "w2"));
      expect(queryByLabelText("What should change")).toBeNull();
      rerender(at("w1", other, "w2"));
      rerender(at("w1", [], null));
      rerender(at("w1", two, "w1"));
      expect((getByLabelText("What should change") as HTMLTextAreaElement).value).toBe("Half a tho");
      // Still on the line it was picked on, not marked outdated.
      expect(getByText("src/a.ts:4")).toBeTruthy();
      expect(document.querySelector("[data-comment-stale]")).toBeNull();
      expect(useReviewComments.getState().byWs.w1 ?? []).toEqual([]);
      expect(useReviewComments.getState().byWs.w2 ?? []).toEqual([]);
      expect(pushToastMock).not.toHaveBeenCalled();
    });

    it("m opens a comment on the focused hunk; ⌘⏎ adds it to the tray and shows it under the hunk", () => {
      const { getByLabelText, getByText } = render(view(two));
      fireEvent.keyDown(window, { key: "m" });
      const field = getByLabelText("What should change");
      expect(getByText("src/a.ts:4–6")).toBeTruthy();
      fireEvent.change(field, { target: { value: "Split this." } });
      fireEvent.keyDown(field, { key: "Enter", metaKey: true });
      const [c] = useReviewComments.getState().byWs.w1;
      expect(c).toMatchObject({ filePath: "src/a.ts", startLine: 4, endLine: 6, note: "Split this.", quote: [" a", "+b", "+c"] });
      expect(getByText("Split this.")).toBeTruthy();
      expect(useReviewComments.getState().liveByWs.w1.size).toBe(1);
    });

    it("a line number starts a comment on that line; shift-click extends it", () => {
      const { getByText, getAllByText, getByRole, container } = render(view(two));
      fireEvent.click(getAllByText("5")[0]);
      expect(getByText("src/a.ts:5")).toBeTruthy();
      fireEvent.click(getAllByText("6")[0], { shiftKey: true });
      expect(getByText("src/a.ts:5–6")).toBeTruthy();
      expect(container.querySelectorAll("[data-picked]")).toHaveLength(2);
      fireEvent.click(getByRole("button", { name: "Cancel" }));
      expect(container.querySelectorAll("[data-picked]")).toHaveLength(0);
    });

    it("Escape in the composer drops the draft and doesn't reach the diff keyboard", () => {
      const seen: string[] = [];
      const onKey = (e: KeyboardEvent) => seen.push(e.key);
      const { getByLabelText, queryByLabelText, container } = render(view(two));
      fireEvent.keyDown(window, { key: "m" });
      const field = getByLabelText("What should change");
      fireEvent.change(field, { target: { value: "Never mind." } });
      window.addEventListener("keydown", onKey);
      try {
        fireEvent.keyDown(field, { key: "Escape" });
      } finally {
        window.removeEventListener("keydown", onKey);
      }
      expect(seen).toEqual([]);
      expect(queryByLabelText("What should change")).toBeNull();
      expect(container.querySelectorAll("[data-picked]")).toHaveLength(0);
      expect(useReviewComments.getState().byWs.w1 ?? []).toEqual([]);
    });

    it("names the shortcut with the app's ⌘⏎ glyph", () => {
      const { getByRole } = render(view(two));
      fireEvent.keyDown(window, { key: "m" });
      expect(getByRole("button", { name: "Ask for this change" }).getAttribute("title")).toBe("Add to the comments for the agent (⌘⏎)");
    });

    it("keeps the typed note when another line is picked, in this hunk or another", () => {
      const twoHunks: DiffFile[] = [{ ...two[0], hunks: [two[0].hunks[0], {
        header: "@@ -20 +21 @@", lines: [], rawText: "y", additions: 1, deletions: 0,
        rows: [{ kind: "add", text: "z", oldLine: null, newLine: 21 }],
      }] }];
      const { getByLabelText, getByText, getAllByText } = render(view(twoHunks));
      fireEvent.click(getAllByText("5")[0]);
      fireEvent.change(getByLabelText("What should change"), { target: { value: "Half a tho" } });
      fireEvent.click(getAllByText("6")[0]);
      expect(getByText("src/a.ts:6")).toBeTruthy();
      expect((getByLabelText("What should change") as HTMLTextAreaElement).value).toBe("Half a tho");
      fireEvent.click(getAllByText("21")[0]);
      expect(getByText("src/a.ts:21")).toBeTruthy();
      const field = getByLabelText("What should change") as HTMLTextAreaElement;
      expect(field.value).toBe("Half a tho");
      // The moved field has the focus, so the next key is typed, not a diff key.
      expect(document.activeElement).toBe(field);
    });

    it("keeps the field open, as outdated, when a refetch changes the hunk under a typed note", () => {
      const { getByLabelText, rerender, container } = render(view(two));
      fireEvent.click(container.querySelectorAll("[data-diff-row]")[1].querySelectorAll("span")[1]);
      fireEvent.change(getByLabelText("What should change"), { target: { value: "Half a tho" } });
      const edited: DiffFile[] = [{ ...two[0], hunks: [{ ...two[0].hunks[0], rawText: "changed",
        rows: [...two[0].hunks[0].rows, { kind: "add", text: "d", oldLine: null, newLine: 7 }] }] }];
      rerender(view(edited));
      const field = getByLabelText("What should change") as HTMLTextAreaElement;
      expect(field.value).toBe("Half a tho");
      expect(container.querySelector("[data-comment-stale]")).toBeTruthy();
      fireEvent.keyDown(field, { key: "Enter", metaKey: true });
      // Added with the place and lines it was written on: the tray shows it outdated.
      const [c] = useReviewComments.getState().byWs.w1;
      expect(c).toMatchObject({ startLine: 5, endLine: 5, quote: ["+b"], note: "Half a tho" });
      expect(useReviewComments.getState().liveByWs.w1.has(`src/a.ts\n${c.fingerprint}`)).toBe(false);
    });

    it("keeps a typed note in the tray when its file leaves the diff", () => {
      pushToastMock.mockClear();
      const { getByLabelText, queryByLabelText, rerender } = render(view(two));
      fireEvent.keyDown(window, { key: "m" });
      fireEvent.change(getByLabelText("What should change"), { target: { value: "Half a tho" } });
      const elsewhere: DiffFile[] = [{ ...two[0], filePath: "src/b.ts" }];
      rerender(view(elsewhere));
      expect(queryByLabelText("What should change")).toBeNull();
      expect(useReviewComments.getState().byWs.w1).toEqual([expect.objectContaining({ filePath: "src/a.ts", note: "Half a tho" })]);
      expect(pushToastMock).toHaveBeenCalledWith(expect.objectContaining({ title: "Your comment was kept" }));
    });

    it("an empty draft whose file left the diff just closes", () => {
      pushToastMock.mockClear();
      const { rerender, queryByLabelText } = render(view(two));
      fireEvent.keyDown(window, { key: "m" });
      rerender(view([{ ...two[0], filePath: "src/b.ts" }]));
      expect(queryByLabelText("What should change")).toBeNull();
      expect(useReviewComments.getState().byWs.w1 ?? []).toEqual([]);
      expect(pushToastMock).not.toHaveBeenCalled();
    });

    it("m on a folded file opens it to show the field, and folding again keeps the note", () => {
      const { getByLabelText, queryByLabelText, container } = render(view(two));
      const folded = () => container.querySelector("[data-collapsed]")!.getAttribute("data-collapsed");
      fireEvent.keyDown(window, { key: " " });
      expect(folded()).toBe("true");
      fireEvent.keyDown(window, { key: "m" });
      expect(folded()).toBe("false");
      fireEvent.change(getByLabelText("What should change"), { target: { value: "Half a tho" } });
      (document.activeElement as HTMLElement).blur();
      fireEvent.keyDown(window, { key: " " });
      fireEvent.keyDown(window, { key: " " });
      expect(folded()).toBe("false");
      expect((queryByLabelText("What should change") as HTMLTextAreaElement | null)?.value).toBe("Half a tho");
    });

    it("offers no comments in the read-only Since base view", () => {
      const { queryByRole, queryByLabelText } = render(view(two, true));
      expect(queryByRole("button", { name: "Ask for a change" })).toBeNull();
      // `m` is left alone there, not claimed and swallowed.
      expect(fireEvent.keyDown(window, { key: "m" })).toBe(true);
      expect(queryByLabelText("What should change")).toBeNull();
      expect(keyboardHelpLine(true)).not.toContain("m ask");
      expect(keyboardHelpLine(false)).toContain("m ask for a change");
    });
  });
  it("renders empty state with no files", () => {
    const { getByText } = render(<DiffView files={[]} stagedCount={2} workspacePath="/w" onAccept={vi.fn()} onReject={vi.fn()} onWhy={vi.fn()} onOpen={vi.fn()} />);
    expect(getByText(/staged/i)).toBeTruthy();
  });
});
