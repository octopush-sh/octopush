/**
 * ReviewCanvas tests (G3 integration)
 *
 * Covers:
 *  - Side by side + whitespace toolbar toggles drive the prefs store
 *  - Accept (hunk) calls ipc.stageHunk
 *  - Reject (hunk) calls ipc.revertHunk and shows the undo bar; Undo applies
 *  - Why? opens the agent-origin drawer and renders the linked message
 *  - Editor-mode toggle renders children
 *  - Accept-all calls ipc.stageAllChanges
 *  - Empty diff shows the empty state
 */

import { describe, it, expect, vi, beforeEach, type MockedFunction } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import { ModalShell } from "./ModalShell";
import { ReviewCanvas, REVIEWBAR_MORE_BELOW } from "./ReviewCanvas";
import { ipc } from "../lib/ipc";
import { useReviewPrefs } from "../stores/reviewPrefsStore";
import { useEditorStore } from "../stores/editorStore";
import { useReviewUnshown } from "../stores/reviewUnshownStore";
import { resetChangedBy, useChangedBy } from "../stores/changedByStore";
import { OUTSIDE } from "../lib/changedBy";
import { READING_GRACE_MS } from "../lib/unshownChanges";
import type { OpenFile } from "../stores/editorStore";

// ─── Mock ipc ─────────────────────────────────────────────────────

vi.mock("../lib/ipc", () => ({
  ipc: {
    stageHunk: vi.fn(),
    revertHunk: vi.fn(),
    applyHunk: vi.fn(),
    stageAllChanges: vi.fn(),
    listFileEdits: vi.fn(),
    getMessage: vi.fn(),
    runTestCommand: vi.fn(),
    setWorkspaceTestCommand: vi.fn(),
    detectDefaultTestCommand: vi.fn(),
    getGitStatus: vi.fn(),
    getGitDiff: vi.fn(),
    // The diff reads each file for in-context highlighting; none on disk here.
    readFileChecked: vi.fn(() => Promise.resolve({ kind: "binary", size: 0, mtime: 0 })),
  },
}));

// The history browser has its own test file — here we only assert the wiring.
vi.mock("./HistoryModal", () => ({
  HistoryModal: ({ projectPath }: { projectPath: string }) => (
    <div data-testid="history-modal">{projectPath}</div>
  ),
}));

// Use unknown cast to avoid overlap error from partial mock typing.
const mockIpc = ipc as unknown as {
  stageHunk: MockedFunction<typeof ipc.stageHunk>;
  revertHunk: MockedFunction<typeof ipc.revertHunk>;
  applyHunk: MockedFunction<typeof ipc.applyHunk>;
  stageAllChanges: MockedFunction<typeof ipc.stageAllChanges>;
  listFileEdits: MockedFunction<typeof ipc.listFileEdits>;
  getMessage: MockedFunction<typeof ipc.getMessage>;
  runTestCommand: MockedFunction<typeof ipc.runTestCommand>;
  setWorkspaceTestCommand: MockedFunction<typeof ipc.setWorkspaceTestCommand>;
  detectDefaultTestCommand: MockedFunction<typeof ipc.detectDefaultTestCommand>;
};

// ─── Helpers ──────────────────────────────────────────────────────

const SAMPLE_DIFF = `diff --git a/src/foo.ts b/src/foo.ts
index abc1234..def5678 100644
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -1,4 +1,5 @@
 const x = 1;
-const y = 2;
+const y = 3;
+const z = 4;
 export { x, y };
`;

const SAMPLE_GIT_STATUS = {
  branch: "feat/test",
  changedFiles: [{ path: "src/foo.ts", status: "modified" as const, staged: false, unstaged: true, conflicted: false }],
  ahead: 0,
  behind: 0,
  hasUpstream: false,
  conflicted: 0,
  aheadBehindKnown: true,
  operation: null,
};

function renderCanvas(overrides?: Partial<Parameters<typeof ReviewCanvas>[0]>) {
  return render(
    <ReviewCanvas
      workspaceId="ws-1"
      workspacePath="/tmp/ws"
      gitStatus={SAMPLE_GIT_STATUS}
      gitDiff={SAMPLE_DIFF}
      {...overrides}
    />,
  );
}

// ─── Setup ─────────────────────────────────────────────────────────

beforeEach(() => {
  vi.resetAllMocks();
  mockIpc.stageHunk.mockResolvedValue(undefined);
  mockIpc.revertHunk.mockResolvedValue(undefined);
  mockIpc.applyHunk.mockResolvedValue(undefined);
  mockIpc.stageAllChanges.mockResolvedValue(undefined);
  mockIpc.listFileEdits.mockResolvedValue([]);
  mockIpc.getMessage.mockResolvedValue({
    id: 42,
    workspaceId: "ws-1",
    role: "assistant",
    content: "I updated the constant y to 3 and added z.",
    model: "claude-sonnet-4-6",
    inputTokens: null,
    outputTokens: null,
    costUsd: null,
    createdAt: new Date().toISOString(),
  });
  mockIpc.detectDefaultTestCommand.mockResolvedValue(null);
  useReviewPrefs.setState({ readingMode: "inline", ignoreWhitespace: false });
});

// ─── Toolbar toggles ───────────────────────────────────────────────

describe("ReviewCanvas toolbar", () => {
  it("Side by side is one toggle icon: on sets the store to sbs", () => {
    renderCanvas();
    const sbs = screen.getByRole("button", { name: "Side by side" });
    expect(sbs).toHaveAttribute("aria-pressed", "false");
    expect(sbs).toHaveAttribute("title", "Side by side");
    fireEvent.click(sbs);
    expect(useReviewPrefs.getState().readingMode).toBe("sbs");
    expect(sbs).toHaveAttribute("aria-pressed", "true");
  });

  it("Side by side, pressed again, sets the store back to inline", () => {
    useReviewPrefs.setState({ readingMode: "sbs" });
    renderCanvas();
    fireEvent.click(screen.getByRole("button", { name: "Side by side" }));
    expect(useReviewPrefs.getState().readingMode).toBe("inline");
  });

  it("lays out like the spec (§4.5): Diff / Editor and the source first, icons, then Accept all at the end", () => {
    const { container } = renderCanvas({ commitsAhead: 2, base: "main" });
    const bar = container.querySelector("header.octo-reviewbar")!;
    // On the canvas's ground: no panel band, no bottom rule.
    expect(bar).not.toHaveClass("bg-octo-panel");
    expect(bar.className).not.toMatch(/\bborder-b\b/);
    const view = screen.getByRole("radiogroup", { name: "View" });
    const source = screen.getByRole("radiogroup", { name: "Diff source" });
    // Small segmented controls (22px segments).
    expect(screen.getByRole("radio", { name: "Diff view" })).toHaveClass("h-[22px]");
    const order = [view, source, screen.getByRole("button", { name: "Side by side" }), screen.getByRole("button", { name: "Ignore whitespace" }),
      screen.getByRole("button", { name: /^tests$/i }), screen.getByRole("button", { name: "Commit history" }),
      screen.getByRole("button", { name: "Review this change with a model" }), screen.getByRole("button", { name: "Accept all changes" })];
    for (let i = 1; i < order.length; i++) {
      expect(order[i - 1].compareDocumentPosition(order[i]) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    }
    // Every icon button has a title and a name.
    for (const name of ["Side by side", "Ignore whitespace", "Commit history"]) {
      expect(screen.getByRole("button", { name })).toHaveAttribute("title", name);
    }
  });

  it("Commit history opens the history browser from the toolbar (it left the navigator)", () => {
    renderCanvas();
    expect(screen.queryByTestId("history-modal")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Commit history" }));
    expect(screen.getByTestId("history-modal")).toHaveTextContent("/tmp/ws");
  });

  it("whitespace toggle sets the store", () => {
    renderCanvas();
    fireEvent.click(screen.getByRole("button", { name: /ignore whitespace/i }));
    expect(useReviewPrefs.getState().ignoreWhitespace).toBe(true);
  });

  // Visual audit #358: on a narrow canvas the toolbar cut the AI button off at
  // its edge. The secondary toggles are one ladder rung (shed by the
  // `.octo-reviewbar` container query) and "More" grows in to replace them.
  it("the secondary icons are one shed rung; the review pass and Accept all are the floor", () => {
    const { container } = renderCanvas();
    expect(container.querySelector("header")).toHaveClass("octo-reviewbar");
    const rung = screen.getByTestId("review-toolbar-secondary");
    expect(rung).toHaveClass("octo-demote", "octo-demote-secondary");
    for (const name of [/side.?by.?side/i, /ignore whitespace/i, /^tests$/i, /commit history/i]) {
      expect(rung).toContainElement(screen.getByRole("button", { name }));
    }
    for (const name of [/review this change with a model/i, /accept all changes/i]) {
      expect(rung).not.toContainElement(screen.getByRole("button", { name }));
    }
    expect(rung).not.toContainElement(screen.getByRole("radio", { name: /diff view/i }));
    expect(screen.getByRole("button", { name: /more view options/i }).parentElement).toHaveClass(
      "octo-demote",
      "octo-reviewbar-more",
    );
  });

  // Visual review #398, Atelier refined #1352: brass is left for the ceremonial
  // CTA. Accept all ends the review, so it is the surface's everyday primary:
  // the ink casting, heavier than a hunk's ghost Accept (#1924). The icons are
  // mute and take panel-2 while open or pressed, never brass.
  it("Accept all is the ink button; the review pass and More are mute icons, never brass", () => {
    renderCanvas();
    const atRest = (el: Element) => el.className.split(/\s+/).filter((c) => !c.startsWith("focus-visible:")).join(" ");
    const accept = screen.getByRole("button", { name: /accept all changes/i });
    expect(accept).toHaveAttribute("data-variant", "ink");
    expect(accept).toHaveClass("bg-octo-ink-fill", "text-octo-ink-on");
    expect(accept).toHaveAttribute("data-tour", "review-accept-all");
    expect(accept).toHaveTextContent("Accept all");
    expect(atRest(accept)).not.toMatch(/brass/);
    const ai = screen.getByRole("button", { name: /review this change with a model/i });
    expect(ai).toHaveClass("text-octo-mute", "aria-pressed:bg-octo-panel-2");
    expect(ai).toHaveAttribute("data-tour", "review-ai-pass");
    expect(atRest(ai)).not.toMatch(/brass/);
    const more = screen.getByRole("button", { name: /more view options/i });
    expect(more).toHaveClass("text-octo-mute");
    fireEvent.click(ai);
    expect(ai).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("complementary", { name: "Review pass" })).toBeInTheDocument();
  });

  it("leaves an Escape another surface already took: the review pass stays open (#1352 review)", () => {
    renderCanvas();
    fireEvent.click(screen.getByRole("button", { name: /review this change with a model/i }));
    expect(screen.getByRole("complementary", { name: "Review pass" })).toBeInTheDocument();
    // The narrow navigator's drawer folds on this Escape and prevents it.
    const taken = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    taken.preventDefault();
    act(() => {
      window.dispatchEvent(taken);
    });
    expect(screen.getByRole("complementary", { name: "Review pass" })).toBeInTheDocument();
    // An Escape nothing took still closes it.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("complementary", { name: "Review pass" })).toBeNull();
  });

  it("More holds the shed controls: layout, whitespace, tests and history", () => {
    renderCanvas();
    const more = screen.getByRole("button", { name: /more view options/i });
    fireEvent.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    const menu = screen.getByRole("menu", { name: /more view options/i });
    expect(menu).toHaveClass("octo-menu-enter");

    const sbs = screen.getByRole("menuitemcheckbox", { name: /side by side/i });
    expect(sbs).toHaveAttribute("aria-checked", "false");
    fireEvent.click(sbs);
    expect(useReviewPrefs.getState().readingMode).toBe("sbs");
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(more);
    expect(screen.getByRole("menuitemcheckbox", { name: /side by side/i })).toHaveAttribute("aria-checked", "true");
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /ignore whitespace/i }));
    expect(useReviewPrefs.getState().ignoreWhitespace).toBe(true);

    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: /set a test command/i }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByPlaceholderText("npm test")).toBeInTheDocument();

    fireEvent.click(more);
    fireEvent.click(screen.getByRole("menuitem", { name: /commit history/i }));
    expect(screen.queryByRole("menu")).toBeNull();
    expect(screen.getByTestId("history-modal")).toBeInTheDocument();
  });

  it("More closes on Escape and on an outside click, not on its own trigger", () => {
    renderCanvas();
    const more = screen.getByRole("button", { name: /more view options/i });
    fireEvent.click(more);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.mouseDown(more);
    fireEvent.click(more);
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("More and the tests popover close on a press that starts a window drag, which Tauri stops at the document (#1429)", () => {
    const drag = document.createElement("header");
    drag.setAttribute("data-tauri-drag-region", "deep");
    document.body.appendChild(drag);
    // A stand-in for Tauri's drag handler: it stops the press at the document.
    const stop = (e: MouseEvent) => {
      if ((e.target as Element).closest?.("[data-tauri-drag-region]")) e.stopImmediatePropagation();
    };
    document.addEventListener("mousedown", stop);
    try {
      renderCanvas();
      fireEvent.click(screen.getByRole("button", { name: /more view options/i }));
      expect(screen.getByRole("menu")).toBeInTheDocument();
      fireEvent.mouseDown(drag);
      expect(screen.queryByRole("menu")).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: /^tests$/i }));
      expect(screen.getByPlaceholderText("npm test")).toBeInTheDocument();
      fireEvent.mouseDown(drag);
      expect(screen.queryByPlaceholderText("npm test")).toBeNull();
    } finally {
      document.removeEventListener("mousedown", stop);
      drag.remove();
    }
  });

  // Review of #383: More is a `role="menu"`, so it must behave like one from
  // the keyboard — first item focused on open, ↑/↓ between items, focus back
  // on the trigger when it closes.
  it("More opens from the keyboard like a menu: focus, arrows, focus returns", () => {
    renderCanvas();
    const more = screen.getByRole("button", { name: /more view options/i });
    more.focus();
    fireEvent.click(more); // Enter/Space on a focused button arrive as a click
    const menu = screen.getByRole("menu", { name: /more view options/i });
    const sbs = screen.getByRole("menuitemcheckbox", { name: /side by side/i });
    const ws = screen.getByRole("menuitemcheckbox", { name: /ignore whitespace/i });
    const history = screen.getByRole("menuitem", { name: /commit history/i });
    expect(sbs).toHaveFocus();

    fireEvent.keyDown(menu, { key: "ArrowDown" });
    expect(ws).toHaveFocus();
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    fireEvent.keyDown(menu, { key: "ArrowUp" });
    expect(history).toHaveFocus();
    fireEvent.keyDown(menu, { key: "Home" });
    expect(sbs).toHaveFocus();

    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
    expect(more).toHaveFocus();

    fireEvent.click(more);
    fireEvent.keyDown(screen.getByRole("menu"), { key: "End" });
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Home" });
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: /side by side/i }));
    expect(useReviewPrefs.getState().readingMode).toBe("sbs");
    expect(more).toHaveFocus();
  });

  it("More and Tests are the icon button: 28px, mute, panel-2 while open, with a title", () => {
    renderCanvas();
    for (const name of [/more view options/i, /^tests$/i]) {
      const b = screen.getByRole("button", { name });
      expect(b).toHaveClass("h-7", "w-7", "text-octo-mute", "aria-expanded:bg-octo-panel-2");
      expect(b).toHaveAttribute("title");
    }
  });

  // Review of #383: the toolbar's z-index escaped the canvas and competed
  // with the ContextHeader's (20), so its provenance popover painted under it.
  it("the canvas root is its own stacking context, so the toolbar's z-index stays local", () => {
    const { container } = renderCanvas();
    expect(container.firstElementChild).toHaveClass("isolate");
    expect(container.firstElementChild).toContainElement(container.querySelector("header.octo-reviewbar"));
  });

  it("More closes when the toolbar widens past the rung, since its trigger sheds", () => {
    const OriginalRO = globalThis.ResizeObserver;
    let notify: ((width: number) => void) | null = null;
    globalThis.ResizeObserver = class {
      cb: ResizeObserverCallback;
      constructor(cb: ResizeObserverCallback) { this.cb = cb; }
      observe() {
        notify = (width) =>
          this.cb([{ contentRect: { width } } as ResizeObserverEntry], this as unknown as ResizeObserver);
      }
      unobserve() {}
      disconnect() {}
    } as unknown as typeof ResizeObserver;
    try {
      renderCanvas();
      fireEvent.click(screen.getByRole("button", { name: /more view options/i }));
      act(() => notify?.(REVIEWBAR_MORE_BELOW));
      expect(screen.getByRole("menu")).toBeInTheDocument();
      act(() => notify?.(REVIEWBAR_MORE_BELOW + 1));
      expect(screen.queryByRole("menu")).toBeNull();
    } finally {
      globalThis.ResizeObserver = OriginalRO;
    }
  });

  it("More closes when the view switches to the editor", () => {
    renderCanvas();
    fireEvent.click(screen.getByRole("button", { name: /more view options/i }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: /editor view/i }));
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("the tests popover toggles from its button without the outside-click reopening it", () => {
    renderCanvas();
    const tests = screen.getByRole("button", { name: /^tests$/i });
    fireEvent.mouseDown(tests);
    fireEvent.click(tests);
    expect(screen.getByPlaceholderText("npm test")).toBeInTheDocument();
    fireEvent.mouseDown(tests);
    fireEvent.click(tests);
    expect(screen.queryByPlaceholderText("npm test")).toBeNull();
  });
});

// ─── Hunk actions ──────────────────────────────────────────────────

describe("ReviewCanvas hunk actions", () => {
  it("renders the file path", async () => {
    renderCanvas();
    await waitFor(() => {
      expect(screen.getByText(/src\/foo\.ts/)).toBeTruthy();
    });
  });

  it("Accept calls ipc.stageHunk with the hunk raw text", async () => {
    renderCanvas();
    const acceptBtn = await waitFor(
      () => screen.getByRole("button", { name: /accept hunk/i }),
      { timeout: 3000 },
    );
    fireEvent.click(acceptBtn);
    await waitFor(() => {
      expect(mockIpc.stageHunk).toHaveBeenCalledTimes(1);
      expect(mockIpc.stageHunk.mock.calls[0][0]).toBe("/tmp/ws");
      expect(mockIpc.stageHunk.mock.calls[0][1]).toContain("@@");
    });
  });

  it("Reject calls ipc.revertHunk and shows the undo bar; Undo applies the hunk", async () => {
    renderCanvas();
    const rejectBtn = await waitFor(
      () => screen.getByRole("button", { name: /reject hunk/i }),
      { timeout: 3000 },
    );
    fireEvent.click(rejectBtn);
    await waitFor(() => expect(mockIpc.revertHunk).toHaveBeenCalledTimes(1));

    // Undo bar appears
    const undoBtn = await waitFor(() => screen.getByText("Undo"), { timeout: 3000 });
    fireEvent.click(undoBtn);
    await waitFor(() => {
      expect(mockIpc.applyHunk).toHaveBeenCalledTimes(1);
      expect(mockIpc.applyHunk.mock.calls[0][1]).toContain("@@");
    });
  });
});

// ─── Why? drawer ───────────────────────────────────────────────────

describe("ReviewCanvas Why? drawer", () => {
  it("opens the agent-origin drawer and renders the linked message", async () => {
    mockIpc.listFileEdits.mockResolvedValue([
      {
        id: 1,
        workspaceId: "ws-1",
        filePath: "src/foo.ts",
        toolName: "write_file",
        messageId: 42,
        createdAt: new Date().toISOString(),
      },
    ]);

    renderCanvas();
    const whyBtn = await waitFor(
      () => screen.getByRole("button", { name: /why this change/i }),
      { timeout: 3000 },
    );
    fireEvent.click(whyBtn);

    await waitFor(() => expect(mockIpc.getMessage).toHaveBeenCalledWith(42), {
      timeout: 3000,
    });
    await waitFor(() => {
      expect(screen.getByText(/I updated the constant y to 3/)).toBeTruthy();
    }, { timeout: 3000 });
  });

  it("opens under the header of the hunk that asked, and a second Why? or Escape folds it away", async () => {
    renderCanvas();
    const whyBtn = await waitFor(() => screen.getByRole("button", { name: /why this change/i }));
    fireEvent.click(whyBtn);
    const drawer = await screen.findByTestId("review-why-drawer");
    // Right under the hunk header (spec §3.10), inside the file's card.
    expect(whyBtn.closest("[data-hunk-header]")!.nextElementSibling).toBe(drawer);
    expect(drawer.closest("[data-file-card]")).not.toBeNull();
    expect(whyBtn).toHaveAttribute("aria-expanded", "true");
    expect(drawer).toHaveClass("bg-octo-panel");
    expect(drawer.className).not.toMatch(/font-serif/);
    fireEvent.click(whyBtn);
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();

    fireEvent.click(whyBtn);
    await screen.findByTestId("review-why-drawer");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
  });

  it("under a dialog, neither the Why? drawer nor the review pass takes its Escape (#1890)", async () => {
    renderCanvas();
    fireEvent.click(screen.getByRole("button", { name: /review this change with a model/i }));
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: /why this change/i })));
    await screen.findByTestId("review-why-drawer");
    const onClose = vi.fn();
    const dialog = render(<ModalShell onClose={onClose} ariaLabel="An image"><p /></ModalShell>);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("review-why-drawer")).toBeInTheDocument();
    dialog.unmount();
    // Then one surface at a time, as before.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
    expect(screen.getByRole("complementary", { name: "Review pass" })).toBeInTheDocument();
    const again = render(<ModalShell onClose={onClose} ariaLabel="An image"><p /></ModalShell>);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.getByRole("complementary", { name: "Review pass" })).toBeInTheDocument();
    again.unmount();
  });

  it("the Why? drawer leaves an Escape another surface already took (#1352 review)", async () => {
    renderCanvas();
    const whyBtn = await waitFor(() => screen.getByRole("button", { name: /why this change/i }));
    fireEvent.click(whyBtn);
    await screen.findByTestId("review-why-drawer");
    // The narrow navigator's drawer folds on this Escape and prevents it.
    const taken = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    taken.preventDefault();
    act(() => {
      window.dispatchEvent(taken);
    });
    expect(screen.getByTestId("review-why-drawer")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
  });

  // Review of #1381: the drawer outlived its hunk. Its state stayed set after
  // the file left the diff or the view changed, so Escape stopped reaching
  // More and the review pass, and the drawer came back unasked.
  const TWO_HUNKS = `diff --git a/src/foo.ts b/src/foo.ts
index abc1234..def5678 100644
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -1,3 +1,3 @@
 const a = 1;
-const b = 2;
+const b = 20;
 const c = 3;
@@ -20,3 +20,3 @@
 const t = 1;
-const u = 2;
+const u = 21;
 const v = 3;
`;
  // The same file once its first hunk was accepted: the second is now first.
  const SECOND_ONLY = `diff --git a/src/foo.ts b/src/foo.ts
index abc1234..def5678 100644
--- a/src/foo.ts
+++ b/src/foo.ts
@@ -20,3 +20,3 @@
 const t = 1;
-const u = 2;
+const u = 21;
 const v = 3;
`;
  const OTHER_FILE = SAMPLE_DIFF.replaceAll("src/foo.ts", "src/bar.ts");

  function canvas(overrides?: Partial<Parameters<typeof ReviewCanvas>[0]>) {
    return (
      <ReviewCanvas
        workspaceId="ws-1"
        workspacePath="/tmp/ws"
        gitStatus={SAMPLE_GIT_STATUS}
        gitDiff={SAMPLE_DIFF}
        {...overrides}
      />
    );
  }

  async function openWhy(index = 0) {
    const buttons = await waitFor(() => {
      const found = screen.getAllByRole("button", { name: /why this change/i });
      expect(found.length).toBeGreaterThan(index);
      return found;
    });
    fireEvent.click(buttons[index]);
    return screen.findByTestId("review-why-drawer");
  }

  function expectEscapeClosesMore() {
    fireEvent.click(screen.getByRole("button", { name: /more view options/i }));
    expect(screen.getByRole("menu")).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("menu")).toBeNull();
  }

  it("closes when its file leaves the diff, frees Escape, and doesn't come back with the file", async () => {
    const { rerender } = render(canvas());
    await openWhy();
    rerender(canvas({ gitDiff: OTHER_FILE }));
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
    expectEscapeClosesMore();
    rerender(canvas({ gitDiff: SAMPLE_DIFF }));
    await screen.findByRole("button", { name: /why this change/i });
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
  });

  it("closes when its hunk leaves, and never opens under the hunk that takes its index", async () => {
    const { rerender } = render(canvas({ gitDiff: TWO_HUNKS }));
    await openWhy(0);
    rerender(canvas({ gitDiff: SECOND_ONLY }));
    await screen.findByRole("button", { name: /why this change/i });
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
    expect(screen.getByRole("button", { name: /why this change/i })).toHaveAttribute("aria-expanded", "false");
    expectEscapeClosesMore();
  });

  it("follows its hunk when one above it leaves", async () => {
    const { rerender } = render(canvas({ gitDiff: TWO_HUNKS }));
    const before = await openWhy(1);
    expect(before.previousElementSibling).toHaveTextContent("Lines 20–22");
    rerender(canvas({ gitDiff: SECOND_ONLY }));
    const drawer = await screen.findByTestId("review-why-drawer");
    const why = screen.getByRole("button", { name: /why this change/i });
    expect(why).toHaveAttribute("aria-expanded", "true");
    expect(why.closest("[data-hunk-header]")!.nextElementSibling).toBe(drawer);
    expect(drawer.previousElementSibling).toHaveTextContent("Lines 20–22");
    // Still one tap to fold it, on the hunk where it now stands.
    fireEvent.click(why);
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
  });

  it("closes on a switch to the editor, and the diff comes back without it", async () => {
    render(canvas({ children: <div data-testid="editor-content">Editor here</div> }));
    await openWhy();
    fireEvent.click(screen.getByRole("radio", { name: /editor view/i }));
    expect(screen.getByTestId("editor-content")).toBeInTheDocument();
    expectEscapeClosesMore();
    fireEvent.click(screen.getByRole("radio", { name: /diff view/i }));
    await screen.findByRole("button", { name: /why this change/i });
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
  });

  it("closes on a source switch, and the working tree comes back without it", async () => {
    const { rerender } = render(canvas({ commitsAhead: 2, base: "main" }));
    await openWhy();
    // The committed diff can hold the very same hunk: it's another diff all the same.
    rerender(canvas({ commitsAhead: 2, base: "main", source: "committed" }));
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
    expectEscapeClosesMore();
    rerender(canvas({ commitsAhead: 2, base: "main", source: "working" }));
    await screen.findByRole("button", { name: /why this change/i });
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
  });

  it("closes when the canvas moves to another workspace with the same change", async () => {
    const { rerender } = render(canvas());
    await openWhy();
    rerender(canvas({ workspaceId: "ws-2", workspacePath: "/tmp/ws2" }));
    expect(screen.queryByTestId("review-why-drawer")).toBeNull();
  });

  it("shows the not-linked message when no edit matches", async () => {
    renderCanvas();
    const whyBtn = await waitFor(
      () => screen.getByRole("button", { name: /why this change/i }),
      { timeout: 3000 },
    );
    fireEvent.click(whyBtn);
    await waitFor(() => {
      expect(screen.getByText(/isn't attributed to an agent turn/)).toBeTruthy();
    });
  });
});

// ─── View mode + accept-all + empty ────────────────────────────────

describe("ReviewCanvas misc", () => {
  it("renders children (Editor mode) when toggle is clicked", async () => {
    renderCanvas({
      children: <div data-testid="editor-content">Editor here</div>,
    });
    const editorBtn = await waitFor(() => screen.getByText("Editor"), { timeout: 3000 });
    fireEvent.click(editorBtn);
    await waitFor(() => {
      expect(screen.getByTestId("editor-content")).toBeTruthy();
    }, { timeout: 3000 });
  });

  it("Accept all button calls ipc.stageAllChanges", async () => {
    const onDiffChange = vi.fn();
    renderCanvas({ onDiffChange });
    await waitFor(() => screen.getByText("Accept all"), { timeout: 3000 });
    fireEvent.click(screen.getByText("Accept all"));
    await waitFor(() => {
      expect(mockIpc.stageAllChanges).toHaveBeenCalledWith("/tmp/ws");
      expect(onDiffChange).toHaveBeenCalled();
    });
  });

  it("the reject undo is a card with a ghost Undo and a named Dismiss", async () => {
    renderCanvas();
    fireEvent.click(await waitFor(() => screen.getByRole("button", { name: /reject hunk/i })));
    const undo = await screen.findByRole("button", { name: "Undo" });
    expect(undo).toHaveAttribute("data-variant", "ghost");
    const card = undo.closest('[role="status"]')!;
    expect(card).toHaveClass("rounded-card", "bg-octo-panel");
    expect(card).toHaveTextContent("Hunk rejected.");
    // The retired ✕ glyph gave way to an icon button with a name.
    expect(card.textContent).not.toContain("✕");
    fireEvent.click(screen.getByRole("button", { name: "Dismiss" }));
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  });

  it("shows the loading card while the working diff is on its way for this workspace", () => {
    renderCanvas({ gitDiff: "", diffWorkspaceId: null });
    expect(screen.getByTestId("review-diff-loading")).toHaveTextContent("Reading the diff…");
    expect(screen.queryByText(/Nothing to review/)).toBeNull();
  });

  it("says git couldn't read the diff, and Read it again asks for it", () => {
    const onRetryDiff = vi.fn();
    renderCanvas({ gitDiff: "", diffWorkspaceId: "ws-1", diffError: "git timed out", onRetryDiff });
    expect(screen.getByText("Couldn't read the diff")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Read it again" }));
    expect(onRetryDiff).toHaveBeenCalled();
  });

  describe("cards for changed files with no lines (#1407)", () => {
    const status = (...paths: string[]) => ({
      ...SAMPLE_GIT_STATUS,
      changedFiles: paths.map((path) => ({ path, status: "modified" as const, staged: false, unstaged: true, conflicted: false })),
    });
    const quietCards = () => document.querySelectorAll("[data-unshown]");

    it("reads a file status lists and the diff doesn't as on its way, then says plainly it has no lines (#1470)", () => {
      vi.useFakeTimers();
      try {
        const { unmount } = renderCanvas({ gitStatus: status("src/foo.ts", "notes.md"), diffWorkspaceId: "ws-1" });
        expect(quietCards()).toHaveLength(1);
        expect(screen.getByTestId("review-file-reading")).toHaveTextContent("Reading this file's changes…");
        // The Companion's count leaves it out while Review is on screen.
        expect(useReviewUnshown.getState().byWs["ws-1"]).toEqual({ reading: 1, empty: 0 });

        act(() => vi.advanceTimersByTime(READING_GRACE_MS));
        expect(screen.queryByTestId("review-file-reading")).toBeNull();
        expect(screen.getByText("Git lists this file as changed, but its diff has no lines.")).toBeInTheDocument();
        expect(useReviewUnshown.getState().byWs["ws-1"]).toEqual({ reading: 0, empty: 1 });

        // Leaving Review hands the full count back to the Companion.
        unmount();
        expect(useReviewUnshown.getState().byWs["ws-1"]).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    });

    it("gives an untracked folder no card once the diff has its files", () => {
      renderCanvas({ gitStatus: status("src/foo.ts", "src/"), diffWorkspaceId: "ws-1" });
      expect(quietCards()).toHaveLength(0);
    });

    it("holds the cards back until the diff is read with the Ignore whitespace option on screen", () => {
      useReviewPrefs.setState({ ignoreWhitespace: true });
      const { rerender } = renderCanvas({ gitStatus: status("src/foo.ts", "notes.md"), diffWorkspaceId: "ws-1", diffIgnoreWhitespace: false });
      // Just toggled: the diff on screen is still the one read without it.
      expect(quietCards()).toHaveLength(0);
      rerender(
        <ReviewCanvas
          workspaceId="ws-1"
          workspacePath="/tmp/ws"
          gitStatus={status("src/foo.ts", "notes.md")}
          gitDiff={SAMPLE_DIFF}
          diffWorkspaceId="ws-1"
          diffIgnoreWhitespace
        />,
      );
      expect(quietCards()).toHaveLength(1);
      expect(screen.getByText("No lines to show while whitespace is ignored.")).toBeInTheDocument();
    });
  });

  it("keeps the committed view's own empty state while the working diff loads", () => {
    renderCanvas({ gitDiff: "", diffWorkspaceId: null, source: "committed", commitsAhead: 1, base: "main" });
    expect(screen.queryByTestId("review-diff-loading")).toBeNull();
    expect(screen.getByText(/leave the code as it was/)).toBeInTheDocument();
  });

  it("shows empty state when diff is empty", () => {
    renderCanvas({
      gitDiff: "",
      gitStatus: { branch: null, changedFiles: [], ahead: 0, behind: 0, hasUpstream: false, conflicted: 0, aheadBehindKnown: true, operation: null },
    });
    expect(screen.getByText(/Nothing to review/)).toBeTruthy();
  });
});

// ─── Markdown view control ──────────────────────────────────────────

describe("ReviewCanvas — markdown view control", () => {
  const WS = "wsR";
  function seed(file: Pick<OpenFile, "path" | "lang" | "kind">) {
    const f = { content: "# D", savedContent: "# D", mtime: 0, size: 1, version: 0, diskStale: false, ...file } as OpenFile;
    useEditorStore.setState({ filesByWs: { [WS]: [f] }, activeByWs: { [WS]: f.path } });
  }
  beforeEach(() => {
    useEditorStore.setState({ filesByWs: {}, activeByWs: {} });
    useReviewPrefs.setState({ mdView: "split" });
  });

  function renderCanvas(viewMode: "diff" | "editor", active = true) {
    return render(
      <ReviewCanvas active={active} workspaceId={WS} workspacePath="/r" gitStatus={null} gitDiff="" viewMode={viewMode} onViewModeChange={() => {}}>
        <div />
      </ReviewCanvas>,
    );
  }

  // A small segmented control of three icons (#1352): radios, each named
  // and titled.
  const splitBtn = () => screen.queryByRole("radio", { name: /markdown split view/i });

  it("shows all three layouts in editor mode for a markdown file", () => {
    seed({ path: "/r/README.md", lang: "markdown", kind: "text" });
    renderCanvas("editor");
    expect(screen.getByRole("radiogroup", { name: /markdown view/i })).toBeInTheDocument();
    for (const name of [/markdown source only/i, /markdown split view/i, /markdown reading view/i]) {
      const r = screen.getByRole("radio", { name });
      expect(r).toHaveAttribute("title");
      expect(r.querySelector("svg")).not.toBeNull();
    }
  });

  it("marks the active layout as checked", () => {
    seed({ path: "/r/README.md", lang: "markdown", kind: "text" });
    useReviewPrefs.setState({ mdView: "reading" });
    renderCanvas("editor");
    expect(splitBtn()).toHaveAttribute("aria-checked", "false");
    expect(screen.getByRole("radio", { name: /markdown reading view/i })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("hides the control in diff mode", () => {
    seed({ path: "/r/README.md", lang: "markdown", kind: "text" });
    renderCanvas("diff");
    expect(splitBtn()).toBeNull();
  });

  it("hides the control for a non-markdown file", () => {
    seed({ path: "/r/App.tsx", lang: "javascript", kind: "text" });
    renderCanvas("editor");
    expect(splitBtn()).toBeNull();
  });

  it("clicking a layout writes it to the pref", () => {
    seed({ path: "/r/README.md", lang: "markdown", kind: "text" });
    renderCanvas("editor");
    fireEvent.click(screen.getByRole("radio", { name: /markdown reading view/i }));
    expect(useReviewPrefs.getState().mdView).toBe("reading");
    fireEvent.click(screen.getByRole("radio", { name: /markdown source only/i }));
    expect(useReviewPrefs.getState().mdView).toBe("source");
  });

  // macOS turns ⌥M into "µ", so the handler keys off the physical code.
  it("⌥⌘M cycles the layout while the control is on screen", () => {
    seed({ path: "/r/README.md", lang: "markdown", kind: "text" });
    renderCanvas("editor");
    fireEvent.keyDown(window, { code: "KeyM", key: "µ", altKey: true, metaKey: true });
    expect(useReviewPrefs.getState().mdView).toBe("reading");
    fireEvent.keyDown(window, { code: "KeyM", key: "µ", altKey: true, metaKey: true });
    expect(useReviewPrefs.getState().mdView).toBe("source");
  });

  it("⌥⌘M does nothing when the control is hidden", () => {
    seed({ path: "/r/App.tsx", lang: "javascript", kind: "text" });
    renderCanvas("editor");
    fireEvent.keyDown(window, { code: "KeyM", key: "m", altKey: true, metaKey: true });
    expect(useReviewPrefs.getState().mdView).toBe("split");
  });

  it("ignores ⌘M without the Alt modifier", () => {
    seed({ path: "/r/README.md", lang: "markdown", kind: "text" });
    renderCanvas("editor");
    fireEvent.keyDown(window, { code: "KeyM", key: "m", metaKey: true });
    expect(useReviewPrefs.getState().mdView).toBe("split");
  });

  // ModeOverlay keeps its children mounted, so a window-level shortcut bound
  // here would otherwise keep firing from TALK, RUN and DIRECT.
  it("⌥⌘M does nothing while REVIEW is not the mode on screen", () => {
    seed({ path: "/r/README.md", lang: "markdown", kind: "text" });
    renderCanvas("editor", false);
    fireEvent.keyDown(window, { code: "KeyM", key: "µ", altKey: true, metaKey: true });
    expect(useReviewPrefs.getState().mdView).toBe("split");
  });

  // CodeMirror preventDefaults without stopping propagation, so a key another
  // surface already handled must not be handled a second time here.
  it("ignores a ⌥⌘M that another handler already consumed", () => {
    seed({ path: "/r/README.md", lang: "markdown", kind: "text" });
    renderCanvas("editor");
    const e = new KeyboardEvent("keydown", {
      code: "KeyM", key: "µ", altKey: true, metaKey: true, cancelable: true, bubbles: true,
    });
    e.preventDefault();
    window.dispatchEvent(e);
    expect(useReviewPrefs.getState().mdView).toBe("split");
  });
});

// ─── Since base (#851) ─────────────────────────────────────────────

describe("ReviewCanvas source toggle", () => {
  const CLEAN = { ...SAMPLE_GIT_STATUS, changedFiles: [] };

  it("shows no source toggle without commits ahead", () => {
    renderCanvas();
    expect(screen.queryByRole("radiogroup", { name: "Diff source" })).toBeNull();
  });

  it("offers Working tree / Since base and reports the pick", () => {
    const onSourceChange = vi.fn();
    renderCanvas({ commitsAhead: 3, base: "main", onSourceChange });
    const group = screen.getByRole("radiogroup", { name: "Diff source" });
    expect(group).toHaveAttribute("data-tour", "review-diff-source");
    const working = screen.getByRole("radio", { name: "Working tree" });
    const since = screen.getByRole("radio", { name: "Since base · 3 commits" });
    expect(working).toHaveAttribute("aria-checked", "true");
    expect(since).toHaveAttribute("aria-checked", "false");
    expect(working).toHaveAttribute("title", "Uncommitted changes · 1 file");
    expect(since.getAttribute("title")).toMatch(/^Commits since main · read-only$/);
    fireEvent.click(since);
    expect(onSourceChange).toHaveBeenCalledWith("committed");
    // One tab stop, and the arrows choose, as in every segmented control.
    fireEvent.keyDown(group, { key: "ArrowRight" });
    expect(onSourceChange).toHaveBeenLastCalledWith("committed");
  });

  it("puts the commit count on the toolbar's narrow-canvas rung, keeping it in the name (#903)", () => {
    renderCanvas({ commitsAhead: 3, base: "main" });
    const count = screen.getByTestId("review-source-count");
    expect(count.className).toContain("octo-demote-source-count");
    expect(count.textContent).toBe("\u00a0· 3 commits");
    expect(screen.getByRole("radio", { name: "Since base · 3 commits" })).toContainElement(count);
  });

  it("makes the committed view read-only: no Accept / Reject, a lock with a tooltip", () => {
    renderCanvas({ gitStatus: CLEAN, source: "committed", commitsAhead: 2, base: "main", mergeBase: "abc1234" });
    expect(screen.getByRole("radio", { name: "Since base · 2 commits" })).toHaveAttribute("aria-checked", "true");
    const lock = screen.getByRole("img", { name: "Read-only" });
    expect(lock.getAttribute("title")).toMatch(/Read-only: 2 commits since main.*Accept and Reject act on the working tree/);
    expect(screen.queryByRole("button", { name: "Accept hunk" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Reject hunk" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Accept all changes" })).toBeNull();
    // The diff itself still renders, with Why? and the AI pass.
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Review this change with a model" })).toBeInTheDocument();
  });

  it("ignores the a / x hunk keys in the committed view", () => {
    renderCanvas({ gitStatus: CLEAN, source: "committed", commitsAhead: 1, base: "main" });
    fireEvent.keyDown(window, { key: "a" });
    fireEvent.keyDown(window, { key: "x" });
    expect(mockIpc.stageHunk).not.toHaveBeenCalled();
    expect(mockIpc.revertHunk).not.toHaveBeenCalled();
  });

  it("a clean working tree with commits ahead points at the commits", () => {
    const onSourceChange = vi.fn();
    renderCanvas({ gitStatus: CLEAN, gitDiff: "", commitsAhead: 4, base: "main", onSourceChange });
    expect(screen.getByText("The working tree is clean.")).toBeInTheDocument();
    expect(screen.getByText(/committed: 4 commits since main/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Read what was committed" }));
    expect(onSourceChange).toHaveBeenCalledWith("committed");
  });
});

// ─── Changed by (#1477) ───────────────────────────────────────────

describe("ReviewCanvas — Changed by", () => {
  const TWO_FILES = `${SAMPLE_DIFF}diff --git a/src/bar.ts b/src/bar.ts
--- a/src/bar.ts
+++ b/src/bar.ts
@@ -1 +1 @@
-a
+b
`;
  const touch = (stage: string, model: string, loop = 1) => ({ last: { stage, model, loop, task: null, commit: null }, earlier: [] });

  beforeEach(() => {
    resetChangedBy();
    useChangedBy.setState({
      dataByWs: {
        "ws-1": {
          key: "seeded",
          data: { snapshots: { "src/foo.ts": touch("implement", "claude-haiku-5-5", 2) }, trailers: {}, crew: true },
        },
      },
    });
  });

  it("puts the stage on each card, publishes the groups and shows only the picked stage's files", () => {
    renderCanvas({
      gitDiff: TWO_FILES,
      gitStatus: {
        ...SAMPLE_GIT_STATUS,
        changedFiles: [
          ...SAMPLE_GIT_STATUS.changedFiles,
          { path: "src/bar.ts", status: "modified" as const, staged: false, unstaged: true, conflicted: false },
        ],
      },
    });
    const lines = screen.getAllByTestId("review-file-changed-by");
    expect(lines.map((l) => l.textContent)).toEqual(["implement · claude-haiku-5-5 · loop 2", "changed outside the crew"]);
    expect(useChangedBy.getState().shownByWs["ws-1"]).toEqual([
      { key: "implement", label: "implement", files: 1 },
      { key: OUTSIDE, label: "outside the crew", files: 1 },
    ]);
    act(() => useChangedBy.getState().setFilter("ws-1", "implement"));
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    expect(screen.queryByText("src/bar.ts")).toBeNull();
    act(() => useChangedBy.getState().setFilter("ws-1", null));
    expect(screen.getByText("src/bar.ts")).toBeInTheDocument();
  });

  it("says nothing in the This turn view", () => {
    renderCanvas({
      source: "turn",
      turn: { threadId: "t1", messageId: 2, label: "Fix it" },
    });
    expect(screen.queryByTestId("review-file-changed-by")).toBeNull();
  });
});
