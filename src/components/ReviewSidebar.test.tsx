import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { render, screen, act, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { changesFocusSpy, stashSpy, discardSpy } = vi.hoisted(() => ({
  changesFocusSpy: vi.fn(),
  stashSpy: vi.fn(),
  discardSpy: vi.fn(),
}));

// Stub the heavy panels — we only test the sidebar's tab + collapse logic.
// The head (the Changes|Files switch and the fold) is the sidebar's own; the
// ChangesPanel stub registers a focuser so we can exercise the `c` shortcut.
const treeLocateSpy = vi.fn();
// It also opens what the real panel opens out of its own DOM: a menu
// portaled to the body (as GitOpsMenu and the tree's menu are) and the real
// ConfirmDialog (a ModalShell, portaled too).
vi.mock("./ChangesPanel", async () => {
  const { useState } = await import("react");
  const { createPortal } = await import("react-dom");
  const { ConfirmDialog } = await vi.importActual<typeof import("./ConfirmDialog")>("./ConfirmDialog");
  return {
    ChangesPanel: ({
      registerFocusCommit,
      onFileClick,
    }: {
      registerFocusCommit?: (fn: () => void) => void;
      onFileClick?: (path: string) => void;
    }) => {
      registerFocusCommit?.(changesFocusSpy);
      const [menu, setMenu] = useState(false);
      const [confirm, setConfirm] = useState(false);
      return (
        <div data-testid="changes-panel">
          <button type="button" onClick={() => onFileClick?.("src/a.ts")}>
            src/a.ts
          </button>
          <button type="button" onClick={() => setMenu(true)}>
            Git actions
          </button>
          <button type="button" onClick={() => setConfirm(true)}>
            Discard all
          </button>
          {menu &&
            createPortal(
              <div role="menu">
                <button type="button" role="menuitem" onClick={() => { stashSpy(); setMenu(false); }}>
                  Stash changes
                </button>
              </div>,
              document.body,
            )}
          {confirm && (
            <ConfirmDialog
              title="Discard every change?"
              body="The files go back to the last commit."
              destructiveLabel="Discard them"
              onConfirm={() => { discardSpy(); setConfirm(false); }}
              onCancel={() => setConfirm(false)}
            />
          )}
        </div>
      );
    },
  };
});
vi.mock("./CompanionFileTree", () => ({
  CompanionFileTree: ({
    registerLocate,
  }: {
    registerLocate?: (fn: (p: string) => void) => void;
  }) => {
    registerLocate?.(treeLocateSpy);
    return <div data-testid="files-tree" />;
  },
}));

import { CANVAS_TOOLBAR_CLEARANCE, ReviewSidebar } from "./ReviewSidebar";

const baseProps = {
  projectPath: "/repo",
  workspaceId: "w1",
  diff: "",
  fileTree: { rootPath: "/repo", rootLabel: "repo", changedPaths: new Set<string>() },
};

beforeEach(() => {
  localStorage.clear();
  changesFocusSpy.mockClear();
  treeLocateSpy.mockClear();
  stashSpy.mockClear();
  discardSpy.mockClear();
});

describe("ReviewSidebar", () => {
  it("defaults to the Changes tab when there are changes", () => {
    render(<ReviewSidebar changedCount={3} {...baseProps} />);
    expect(screen.getByTestId("changes-panel")).toBeInTheDocument();
    expect(screen.queryByTestId("files-tree")).not.toBeInTheDocument();
  });

  it("defaults to the Files tab when nothing has changed", () => {
    render(<ReviewSidebar changedCount={0} {...baseProps} />);
    expect(screen.getByTestId("files-tree")).toBeInTheDocument();
    expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();
  });

  it("switches to Files when the Files tab is clicked", async () => {
    render(<ReviewSidebar changedCount={3} {...baseProps} />);
    await userEvent.click(screen.getByRole("radio", { name: "Files" }));
    expect(await screen.findByTestId("files-tree")).toBeInTheDocument();
    // Persisted so a remount keeps the choice.
    expect(localStorage.getItem("reviewSidebarTab")).toBe("files");
  });

  it("the head is a small segmented control (Changes · N / Files) and the fold, on the ground (#1352)", () => {
    render(<ReviewSidebar changedCount={3} {...baseProps} />);
    const group = screen.getByRole("radiogroup", { name: "Navigator" });
    const changes = screen.getByRole("radio", { name: "Changes · 3" });
    const files = screen.getByRole("radio", { name: "Files" });
    expect(changes).toHaveAttribute("aria-checked", "true");
    expect(files).toHaveAttribute("aria-checked", "false");
    // The small size (22px) of the shared control; the chosen one is raised.
    expect(changes).toHaveClass("h-[22px]", "bg-octo-panel", "shadow-[var(--lift-soft)]");
    expect(group).toHaveClass("border-octo-border-strong");
    const fold = screen.getByRole("button", { name: "Fold the navigator" });
    expect(fold).toHaveAttribute("title", "Fold the navigator");
    // No frame of its own: no panel ground, no right border.
    const sidebar = screen.getByTestId("review-sidebar");
    expect(sidebar.className).not.toMatch(/\bbg-octo-panel\b|\bborder-r\b/);
  });

  it("the tab switcher shrinks inside a narrow sidebar instead of painting into the canvas", () => {
    // Visual audit #316: at 1024px the sidebar is squeezed below its content
    // width and the Changes|Files buttons drew over the canvas's Diff|Editor
    // toggle. The head clips, every level shrinks, and each segment fills an
    // equal share and keeps its title.
    render(<ReviewSidebar changedCount={3} {...baseProps} />);
    const head = screen.getByTestId("review-sidebar-head");
    expect(head).toHaveClass("min-w-0", "overflow-hidden");
    const changes = screen.getByRole("radio", { name: /changes/i });
    const files = screen.getByRole("radio", { name: "Files" });
    for (const btn of [changes, files]) {
      expect(btn).toHaveClass("min-w-0", "flex-1");
      expect(btn).toHaveAttribute("title");
    }
    const group = screen.getByRole("radiogroup", { name: "Navigator" });
    expect(group.parentElement).toHaveClass("min-w-0", "flex-1", "overflow-hidden");
    expect(screen.getByRole("button", { name: "Fold the navigator" })).toHaveClass("shrink-0");
  });

  it("collapses to a slim strip and a strip icon re-expands to that tab", async () => {
    render(<ReviewSidebar changedCount={2} {...baseProps} />);
    await userEvent.click(screen.getByRole("button", { name: "Fold the navigator" }));

    // Panels are gone; the show control + strip mode icons remain.
    expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Show the navigator" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Changes · 2" })).toBeInTheDocument();

    // Clicking the Files strip icon expands straight into the Files tab.
    await userEvent.click(screen.getByRole("button", { name: "Files" }));
    expect(await screen.findByTestId("files-tree")).toBeInTheDocument();
    expect(localStorage.getItem("reviewSidebarCollapsed")).toBe("0");
  });

  it("the active strip icon is raised on panel, never brass, and has no outline (#398, #1352)", async () => {
    render(<ReviewSidebar changedCount={2} {...baseProps} />);
    await userEvent.click(screen.getByRole("button", { name: "Fold the navigator" }));
    const active = screen
      .getByTestId("review-sidebar-strip")
      .querySelector<HTMLElement>('button[aria-pressed="true"]')!;
    expect(active).toHaveClass("bg-octo-panel", "text-octo-ivory", "shadow-[var(--lift-soft)]");
    const atRest = active.className.split(/\s+/).filter((c) => !c.startsWith("focus-visible:")).join(" ");
    expect(atRest).not.toMatch(/brass/);
    expect(active).not.toHaveClass("border");
    expect(active.style.borderColor).toBe("");
  });

  it("the focus-commit shortcut reveals the Changes tab and focuses the commit box", async () => {
    let focusCommit: (() => void) | undefined;
    render(
      <ReviewSidebar
        changedCount={0}
        {...baseProps}
        registerFocusCommit={(fn) => { focusCommit = fn; }}
      />,
    );
    // changedCount 0 → starts on Files, so ChangesPanel is not mounted.
    expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();

    // Fire the shortcut: it must switch to Changes and focus the commit box.
    act(() => focusCommit?.());
    expect(await screen.findByTestId("changes-panel")).toBeInTheDocument();
    expect(changesFocusSpy).toHaveBeenCalled();
  });

  it("reveal from the Changes tab opens Files and replays the request", async () => {
    // The blocking regression: the tree is only mounted on the Files tab, and
    // Review defaults to Changes whenever there are changes — which is exactly
    // when a reviewer asks "where is this file".
    let reveal: ((p: string) => void) | null = null;
    render(
      <ReviewSidebar
        changedCount={3}
        {...baseProps}
        fileTree={{ ...baseProps.fileTree, registerLocate: (fn) => { reveal = fn; } }}
      />,
    );
    expect(screen.getByTestId("changes-panel")).toBeInTheDocument();
    expect(treeLocateSpy).not.toHaveBeenCalled();

    await act(async () => reveal!("/repo/src/App.tsx"));

    // FadeSwap holds the outgoing panel for its 120ms exit before the tree
    // mounts and registers — the replay lands then, not synchronously.
    await screen.findByTestId("files-tree");
    await waitFor(() => expect(treeLocateSpy).toHaveBeenCalledWith("/repo/src/App.tsx"));
  });

  it("reveal from a collapsed sidebar expands it and replays the request", async () => {
    localStorage.setItem("reviewSidebarCollapsed", "1");
    let reveal: ((p: string) => void) | null = null;
    render(
      <ReviewSidebar
        changedCount={0}
        {...baseProps}
        fileTree={{ ...baseProps.fileTree, registerLocate: (fn) => { reveal = fn; } }}
      />,
    );
    expect(screen.queryByTestId("files-tree")).not.toBeInTheDocument();

    await act(async () => reveal!("/repo/src/lib/modeMeta.ts"));

    await screen.findByTestId("files-tree");
    await waitFor(() => expect(treeLocateSpy).toHaveBeenCalledWith("/repo/src/lib/modeMeta.ts"));
  });

  // Visual audit #358: at 1280×800 the Review area is ~720px, and a 280px tree
  // beside the diff left neither toolbar room for its controls.
  describe("narrow Review area", () => {
    let areaWidth = 0;
    let observers: Array<() => void> = [];
    const OriginalRO = globalThis.ResizeObserver;

    beforeEach(() => {
      observers = [];
      globalThis.ResizeObserver = class {
        cb: () => void;
        constructor(cb: () => void) { this.cb = cb; }
        observe() { observers.push(this.cb); }
        unobserve() {}
        disconnect() {}
      } as unknown as typeof ResizeObserver;
    });
    afterEach(() => {
      globalThis.ResizeObserver = OriginalRO;
    });

    function renderInArea(width: number, props: Partial<React.ComponentProps<typeof ReviewSidebar>> = {}) {
      areaWidth = width;
      const area = document.createElement("div");
      Object.defineProperty(area, "clientWidth", { get: () => areaWidth });
      document.body.appendChild(area);
      return render(<ReviewSidebar changedCount={2} {...baseProps} {...props} />, { container: area });
    }
    const resizeArea = (width: number) =>
      act(() => {
        areaWidth = width;
        observers.forEach((cb) => cb());
      });

    it("starts collapsed below 760px even when the stored preference is expanded", () => {
      localStorage.setItem("reviewSidebarCollapsed", "0");
      renderInArea(720);
      expect(screen.getByTestId("review-sidebar-strip")).toBeInTheDocument();
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();
    });

    it("stays expanded at 760px and wider", () => {
      renderInArea(760);
      expect(screen.getByTestId("changes-panel")).toBeInTheDocument();
    });

    it("an unmeasured (hidden) area keeps the stored preference", () => {
      renderInArea(0);
      expect(screen.getByTestId("changes-panel")).toBeInTheDocument();
    });

    it("collapses when the area narrows and restores the preference when it widens", () => {
      renderInArea(1000);
      expect(screen.getByTestId("changes-panel")).toBeInTheDocument();
      resizeArea(700);
      expect(screen.getByTestId("review-sidebar-strip")).toBeInTheDocument();
      resizeArea(1000);
      expect(screen.getByTestId("changes-panel")).toBeInTheDocument();
    });

    it("expanding while narrow is transient: it never overwrites the stored preference", async () => {
      localStorage.setItem("reviewSidebarCollapsed", "1");
      renderInArea(700);
      await userEvent.click(screen.getByRole("button", { name: "Show the navigator" }));
      expect(screen.getByTestId("changes-panel")).toBeInTheDocument();
      expect(localStorage.getItem("reviewSidebarCollapsed")).toBe("1");

      await userEvent.click(screen.getByRole("button", { name: "Fold the navigator" }));
      expect(screen.getByTestId("review-sidebar-strip")).toBeInTheDocument();
      expect(localStorage.getItem("reviewSidebarCollapsed")).toBe("1");
    });

    it("opens over the canvas where it can't sit beside it (a 368px area), and folds like a drawer (#1352 sweep)", async () => {
      const onPick = vi.fn();
      renderInArea(368, { onChangesFileClick: onPick });
      expect(screen.getByTestId("review-sidebar-strip")).toBeInTheDocument();
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();

      await userEvent.click(screen.getByRole("button", { name: "Show the navigator" }));
      const panel = screen.getByTestId("review-sidebar");
      // Over the canvas at its own width, never squeezed to a few px: the
      // strip stays in flow beside it, so the canvas doesn't move.
      expect(panel).toHaveAttribute("data-overlay");
      expect(panel.className).toContain("absolute");
      expect(panel.className).toContain("left-full");
      expect(panel.style.width).toBe("232px");
      expect(screen.getByTestId("review-sidebar-strip")).toBeInTheDocument();
      expect(screen.getByTestId("changes-panel")).toBeInTheDocument();

      // A picked file folds it, so the diff shows.
      await userEvent.click(screen.getByRole("button", { name: "src/a.ts" }));
      expect(onPick).toHaveBeenCalledWith("src/a.ts");
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();

      // Escape from inside it folds it too.
      await userEvent.click(screen.getByRole("button", { name: "Show the navigator" }));
      screen.getByRole("button", { name: "src/a.ts" }).focus();
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();

      // And so does a click outside it.
      await userEvent.click(screen.getByRole("button", { name: "Show the navigator" }));
      await userEvent.click(document.body);
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();
      expect(localStorage.getItem("reviewSidebarCollapsed")).toBeNull();
    });

    it("runs a menu action and a confirm the overlay opens out of its own DOM (#1352 review)", async () => {
      renderInArea(368);
      await userEvent.click(screen.getByRole("button", { name: "Show the navigator" }));
      // A portaled menu: the press on its item is the panel's, so the panel
      // stays and the item's action runs.
      await userEvent.click(screen.getByRole("button", { name: "Git actions" }));
      await userEvent.click(screen.getByRole("menuitem", { name: "Stash changes" }));
      expect(stashSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("review-sidebar")).toHaveAttribute("data-overlay");

      // The real ConfirmDialog (a ModalShell, portaled): its buttons work and
      // its Escape is its own.
      await userEvent.click(screen.getByRole("button", { name: "Discard all" }));
      const dialog = await screen.findByRole("dialog", { name: /Discard every change/ });
      await userEvent.keyboard("{Escape}");
      expect(dialog).not.toBeInTheDocument();
      expect(screen.getByTestId("review-sidebar")).toHaveAttribute("data-overlay");
      await userEvent.click(screen.getByRole("button", { name: "Discard all" }));
      await userEvent.click(await screen.findByRole("button", { name: "Discard them" }));
      expect(discardSpy).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("review-sidebar")).toHaveAttribute("data-overlay");

      // A press that is really outside still folds it.
      await userEvent.click(document.body);
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();
    });

    it("folds on a press that starts a window drag, which Tauri stops at the document (#1429)", async () => {
      const drag = document.createElement("header");
      drag.setAttribute("data-tauri-drag-region", "deep");
      document.body.appendChild(drag);
      // A stand-in for Tauri's drag handler: it stops the press at the document.
      const stop = (e: MouseEvent) => {
        if ((e.target as Element).closest?.("[data-tauri-drag-region]")) e.stopImmediatePropagation();
      };
      document.addEventListener("mousedown", stop);
      try {
        renderInArea(368);
        await userEvent.click(screen.getByRole("button", { name: "Show the navigator" }));
        // A press in a menu the panel portaled out still keeps it open.
        await userEvent.click(screen.getByRole("button", { name: "Git actions" }));
        await userEvent.click(screen.getByRole("menuitem", { name: "Stash changes" }));
        expect(screen.getByTestId("changes-panel")).toBeInTheDocument();
        await userEvent.pointer({ keys: "[MouseLeft>]", target: drag });
        expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();
        await userEvent.pointer({ keys: "[/MouseLeft]", target: drag });
      } finally {
        document.removeEventListener("mousedown", stop);
        drag.remove();
      }
    });

    it("takes the focus as it opens and gives it back to its opener as it folds (#1352 review)", async () => {
      renderInArea(368, { onChangesFileClick: vi.fn() });
      const show = screen.getByRole("button", { name: "Show the navigator" });
      expect(show).toHaveAttribute("aria-expanded", "false");
      await userEvent.click(show);
      const panel = screen.getByTestId("review-sidebar");
      expect(show).toHaveAttribute("aria-expanded", "true");
      expect(show).toHaveAttribute("aria-controls", panel.id);
      // The focus is inside: the head's chosen segment, the first stop.
      expect(panel.contains(document.activeElement)).toBe(true);
      expect(document.activeElement).toBe(screen.getByRole("radio", { name: "Changes · 2" }));

      // Escape: folded, and the focus is back on the opener, not the body.
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();
      expect(document.activeElement).toBe(show);
      expect(show).toHaveAttribute("aria-expanded", "false");

      // Opened from the strip's Files button, it goes back there.
      const files = screen.getByRole("button", { name: "Files" });
      await userEvent.click(files);
      expect(screen.getByTestId("review-sidebar").contains(document.activeElement)).toBe(true);
      await userEvent.click(screen.getByRole("button", { name: "Fold the navigator" }));
      expect(document.activeElement).toBe(files);

      // A picked file folds it and returns the focus too.
      await userEvent.click(screen.getByRole("button", { name: "Changes · 2" }));
      await userEvent.click(screen.getByRole("button", { name: "src/a.ts" }));
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();
      expect(document.activeElement).toBe(screen.getByRole("button", { name: "Changes · 2" }));

      // Escape with the focus left on the opener folds it as well.
      await userEvent.click(show);
      show.focus();
      await userEvent.keyboard("{Escape}");
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();

      // A click outside that lands nowhere focusable gives the opener the
      // focus once the click is done.
      await userEvent.click(show);
      await userEvent.click(document.body);
      expect(screen.queryByTestId("changes-panel")).not.toBeInTheDocument();
      await waitFor(() => expect(document.activeElement).toBe(show));
    });

    it("starts under the canvas's toolbar and beside the strip, so neither Accept all nor its opener is covered (#1352 review)", async () => {
      // A saved width wider than the room: it is capped to what's left of
      // the area beside the strip.
      localStorage.setItem("reviewSidebarWidth", "480");
      renderInArea(368);
      await userEvent.click(screen.getByRole("button", { name: "Show the navigator" }));
      const panel = screen.getByTestId("review-sidebar");
      expect(panel.style.top).toBe(`${CANVAS_TOOLBAR_CLEARANCE}px`);
      expect(panel.className).toContain("left-full");
      expect(panel.className).not.toMatch(/(^|\s)(inset-y-0|top-0|left-0)(\s|$)/);
      expect(panel.style.width).toBe(`${368 - 44 - 12}px`);
    });

    it("clears exactly the canvas's toolbar row: ReviewCanvas's header is h-8 with mb-2.5", async () => {
      // @ts-expect-error node:fs is untyped in this project
      const fs = await import("node:fs");
      const src = fs.readFileSync("src/components/ReviewCanvas.tsx", "utf8") as string;
      const header = src.match(/<header ref=\{toolbarRef\} className="([^"]+)"/)?.[1] ?? "";
      expect(header.split(" ")).toEqual(expect.arrayContaining(["h-8", "mb-2.5"]));
      expect(CANVAS_TOOLBAR_CLEARANCE).toBe(32 + 10);
    });

    it("sits beside the canvas again once the area holds both", async () => {
      renderInArea(368);
      await userEvent.click(screen.getByRole("button", { name: "Show the navigator" }));
      expect(screen.getByTestId("review-sidebar")).toHaveAttribute("data-overlay");
      resizeArea(1000);
      expect(screen.getByTestId("review-sidebar")).not.toHaveAttribute("data-overlay");
    });

    it("the focus-commit shortcut still reveals Changes on a narrow area", async () => {
      let focusCommit: (() => void) | undefined;
      renderInArea(700, { registerFocusCommit: (fn) => { focusCommit = fn; } });
      expect(screen.getByTestId("review-sidebar-strip")).toBeInTheDocument();
      act(() => focusCommit?.());
      expect(await screen.findByTestId("changes-panel")).toBeInTheDocument();
      expect(changesFocusSpy).toHaveBeenCalled();
    });
  });

  describe("resize", () => {
    it("drags the right edge to widen, clamps, and persists on release", () => {
      render(<ReviewSidebar changedCount={0} {...baseProps} />);
      const sidebar = screen.getByTestId("review-sidebar");
      const handle = screen.getByRole("separator", { name: /resize changes & files/i });
      // 232px by default (spec §4.5).
      expect(sidebar.style.width).toBe("232px");

      act(() => {
        handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 232 }));
        window.dispatchEvent(new MouseEvent("mousemove", { clientX: 400 }));
      });
      expect(sidebar.style.width).toBe("400px");

      act(() => {
        window.dispatchEvent(new MouseEvent("mousemove", { clientX: 5000 }));
        window.dispatchEvent(new MouseEvent("mouseup"));
      });
      expect(sidebar.style.width).toBe("640px");
      expect(localStorage.getItem("reviewSidebarWidth")).toBe("640");
    });

    it("an unmount mid-drag releases the body and the window listeners", () => {
      const { unmount } = render(<ReviewSidebar changedCount={0} {...baseProps} />);
      const handle = screen.getByRole("separator", { name: /resize changes & files/i });
      act(() => {
        handle.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, clientX: 280 }));
      });
      expect(document.body.style.cursor).toBe("col-resize");
      const removeSpy = vi.spyOn(window, "removeEventListener");
      unmount();
      expect(document.body.style.cursor).toBe("");
      expect(document.body.style.userSelect).toBe("");
      expect(removeSpy).toHaveBeenCalledWith("mousemove", expect.any(Function));
      expect(removeSpy).toHaveBeenCalledWith("mouseup", expect.any(Function));
      removeSpy.mockRestore();
    });

    it("restores the stored width and double-click resets it", async () => {
      localStorage.setItem("reviewSidebarWidth", "420");
      render(<ReviewSidebar changedCount={0} {...baseProps} />);
      const sidebar = screen.getByTestId("review-sidebar");
      expect(sidebar.style.width).toBe("420px");
      await userEvent.dblClick(screen.getByRole("separator", { name: /resize changes & files/i }));
      expect(sidebar.style.width).toBe("232px");
      expect(localStorage.getItem("reviewSidebarWidth")).toBe("232");
    });

    it("resizes from the keyboard with the arrow keys", async () => {
      render(<ReviewSidebar changedCount={0} {...baseProps} />);
      const handle = screen.getByRole("separator", { name: /resize changes & files/i });
      handle.focus();
      await userEvent.keyboard("{ArrowRight}{ArrowRight}");
      expect(screen.getByTestId("review-sidebar").style.width).toBe("264px");
      await userEvent.keyboard("{Home}");
      expect(screen.getByTestId("review-sidebar").style.width).toBe("200px");
    });
  });
});
